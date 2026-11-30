//! Apply Linux graphics compatibility defaults before GTK/WebKit initialization.
//!
//! WebKit's DMA-BUF path can fail with GBM buffer errors, while native Wayland
//! can terminate GTK with a protocol error (#406). Prefer X11 when advertised,
//! but let GTK fall back to Wayland if that display cannot actually be opened.
//!
//! The NVIDIA proprietary driver is the exception: under XWayland its WebKit
//! window stops repainting once a dialog opens and turns black when restored,
//! so Wayland sessions on that driver keep GTK's native Wayland backend.

use std::{env, ffi::OsString, path::Path};

fn is_truthy_env(value: Option<OsString>) -> bool {
    value.is_some_and(|raw| {
        let text = raw.to_string_lossy();
        matches!(
            text.trim().to_ascii_lowercase().as_str(),
            "1" | "true" | "yes" | "on"
        )
    })
}

fn is_cage_desktop(value: Option<OsString>) -> bool {
    value.is_some_and(|raw| {
        raw.to_string_lossy()
            .split(':')
            .any(|segment| segment.trim().eq_ignore_ascii_case("cage"))
    })
}

fn is_kiosk_mode(args: &[OsString], get: impl Fn(&str) -> Option<OsString>) -> bool {
    args.iter().any(|arg| arg == "--kiosk")
        || is_truthy_env(get("CPA_KIOSK"))
        || is_cage_desktop(get("XDG_CURRENT_DESKTOP"))
        || is_cage_desktop(get("XDG_SESSION_DESKTOP"))
}

fn software_rendering_requested(args: &[OsString]) -> bool {
    args.iter().any(|arg| arg == "--software")
}

/// Returns true when the app is launched in single-window kiosk mode (e.g. under
/// the Cage Wayland compositor on Raspberry Pi, via `--kiosk`, or `CPA_KIOSK=1`).
pub(super) fn kiosk_mode() -> bool {
    let args: Vec<OsString> = env::args_os().collect();
    is_kiosk_mode(&args, |key| env::var_os(key))
}

/// Keep Linux's main window opaque to avoid the partial blank content / repaint
/// regression reported on both AMD/KDE and NVIDIA/Hyprland after transparency
/// was enabled. Partial repaints can leave the untouched area transparent;
/// switching themes or forcing X11 does not fix the underlying window mode.
/// See https://github.com/router-for-me/EasyCLIProxyAPI/issues/491.
/// Native window materials are only supported on Windows/macOS in this app,
/// so Linux does not need the transparent window used by those materials.
/// In kiosk mode (e.g. Cage on Raspberry Pi), also strip GTK client-side
/// decorations and start maximized so the app fills the entire display cleanly.
/// This must run before Builder::build creates the GTK window and WebView;
/// setting an opaque background in setup does not undo transparent creation.
pub(super) fn configure_main_window(config: &mut tauri::utils::config::Config) {
    configure_main_window_for_mode(config, kiosk_mode());
}

fn configure_main_window_for_mode(config: &mut tauri::utils::config::Config, kiosk: bool) {
    if let Some(window) = config
        .app
        .windows
        .iter_mut()
        .find(|window| window.label == "main")
    {
        window.transparent = false;
        if kiosk {
            window.decorations = false;
            window.maximized = true;
            window.resizable = true;
        }
    }
}

fn defaults(
    get: impl Fn(&str) -> Option<OsString>,
    nvidia_driver: bool,
    aarch64_linux: bool,
    kiosk: bool,
    force_software: bool,
) -> Vec<(&'static str, &'static str)> {
    let mut values = Vec::new();
    // On aarch64 Linux (e.g. Raspberry Pi with Mesa VC4/V3D), disabling DMA-BUF
    // forces WebKitGTK into slow CPU pixel readback / SHM compositing. Keep
    // hardware DMA-BUF enabled by default unless `--software` or an explicit env
    // override is set.
    if (force_software || !aarch64_linux) && get("WEBKIT_DISABLE_DMABUF_RENDERER").is_none() {
        values.push(("WEBKIT_DISABLE_DMABUF_RENDERER", "1"));
    }
    let wayland_session = get("WAYLAND_DISPLAY").is_some_and(|value| !value.is_empty());
    let x11_session = get("DISPLAY").is_some_and(|value| !value.is_empty());
    if get("GDK_BACKEND").is_none() {
        if aarch64_linux && wayland_session {
            // Explicitly select native Wayland on aarch64 (e.g. Raspberry Pi under
            // Cage/labwc/Wayfire) so GTK3 skips X11 probing and XWayland overhead.
            values.push(("GDK_BACKEND", "wayland"));
        } else if x11_session && !(wayland_session && (nvidia_driver || aarch64_linux)) {
            values.push(("GDK_BACKEND", "x11,wayland"));
        }
    }
    // On Raspberry Pi / kiosk sessions, disable the AT-SPI D-Bus accessibility
    // bridge (which serializes every GTK/WebKit hover and DOM event over D-Bus)
    // and cap WebKit Skia painting threads so Cage/libinput stay responsive on
    // 4-core Cortex-A72 CPUs.
    if aarch64_linux || kiosk {
        if get("NO_AT_BRIDGE").is_none() {
            values.push(("NO_AT_BRIDGE", "1"));
        }
        if get("GTK_A11Y").is_none() {
            values.push(("GTK_A11Y", "none"));
        }
        if get("WEBKIT_SKIA_GPU_PAINTING_THREADS").is_none() {
            values.push(("WEBKIT_SKIA_GPU_PAINTING_THREADS", "2"));
        }
        if get("WEBKIT_SKIA_CPU_PAINTING_THREADS").is_none() {
            values.push(("WEBKIT_SKIA_CPU_PAINTING_THREADS", "2"));
        }
    }
    values
}

/// Tune WebKitGTK on aarch64 Linux / kiosk sessions:
/// - Inject `window.__CPA_DEFAULT_PERF_MODE__ = 'lite'` at DocumentStart so
///   lite mode activates reliably even when WebKitGTK spoofs `Linux x86_64`.
/// - Disable animated smooth scrolling and page cache to reduce CPU/GPU and RAM pressure.
pub(super) fn configure_main_webview(window: &tauri::WebviewWindow, kiosk: bool) {
    if !(cfg!(target_arch = "aarch64") || kiosk) {
        return;
    }
    let _ = window.with_webview(|webview| {
        use webkit2gtk::{
            SettingsExt, UserContentInjectedFrames, UserContentManagerExt, UserScript,
            UserScriptInjectionTime, WebViewExt,
        };
        let inner = webview.inner();
        if let Some(settings) = inner.settings() {
            settings.set_enable_smooth_scrolling(false);
            settings.set_enable_page_cache(false);
        }
        if let Some(manager) = inner.user_content_manager() {
            let script = UserScript::new(
                "window.__CPA_DEFAULT_PERF_MODE__='lite';try{document.documentElement.dataset.perfMode='lite';}catch(_){}",
                UserContentInjectedFrames::TopFrame,
                UserScriptInjectionTime::Start,
                &[],
                &[],
            );
            manager.add_script(&script);
        }
    });
}

fn nvidia_driver_loaded() -> bool {
    Path::new("/proc/driver/nvidia/version").exists()
        || Path::new("/sys/module/nvidia_drm").exists()
}

/// # Safety
/// Must run on the main thread before any other threads or GUI libraries start.
pub(super) unsafe fn configure() {
    let aarch64_linux = cfg!(target_arch = "aarch64");
    let args: Vec<OsString> = env::args_os().collect();
    let kiosk = is_kiosk_mode(&args, |key| env::var_os(key));
    let force_software = software_rendering_requested(&args);
    for (key, value) in defaults(
        |key| env::var_os(key),
        nvidia_driver_loaded(),
        aarch64_linux,
        kiosk,
        force_software,
    ) {
        // SAFETY: the caller guarantees single-threaded startup.
        unsafe { env::set_var(key, value) };
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn main_window_is_opaque_without_changing_other_window_settings() {
        let mut config: tauri::utils::config::Config =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let mut other = config.app.windows[0].clone();
        other.label = "other".into();
        other.transparent = true;
        config.app.windows.insert(0, other);
        let mut expected = serde_json::to_value(&config).unwrap();
        expected["app"]["windows"][1]["transparent"] = serde_json::json!(false);

        configure_main_window_for_mode(&mut config, false);

        assert_eq!(serde_json::to_value(&config).unwrap(), expected);
    }

    #[test]
    fn kiosk_mode_strips_decorations_and_maximizes_main_window() {
        let mut config: tauri::utils::config::Config =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        configure_main_window_for_mode(&mut config, true);
        let main = config
            .app
            .windows
            .iter()
            .find(|window| window.label == "main")
            .unwrap();
        assert!(!main.transparent);
        assert!(!main.decorations);
        assert!(main.maximized);
        assert!(main.resizable);
    }

    #[test]
    fn kiosk_mode_detects_cli_flag_env_and_cage_desktop() {
        let no_env = |_: &str| None;
        assert!(!is_kiosk_mode(&[OsString::from("cpa-gui")], no_env));
        assert!(is_kiosk_mode(
            &[OsString::from("cpa-gui"), OsString::from("--kiosk")],
            no_env,
        ));
        assert!(is_kiosk_mode(&[], |key| {
            (key == "CPA_KIOSK").then(|| OsString::from("1"))
        }));
        assert!(is_kiosk_mode(&[], |key| {
            (key == "XDG_CURRENT_DESKTOP").then(|| OsString::from("cage"))
        }));
        assert!(is_kiosk_mode(&[], |key| {
            (key == "XDG_SESSION_DESKTOP").then(|| OsString::from("Cage"))
        }));
        assert!(!is_kiosk_mode(&[], |key| {
            (key == "CPA_KIOSK").then(|| OsString::from("0"))
        }));
    }

    #[test]
    fn missing_main_window_is_left_unchanged() {
        let mut config = tauri::utils::config::Config::default();
        config.app.windows.clear();
        configure_main_window_for_mode(&mut config, true);
        assert!(config.app.windows.is_empty());
    }

    fn settings_with_options(
        environment: &[(&str, &str)],
        nvidia_driver: bool,
        aarch64_linux: bool,
        kiosk: bool,
        force_software: bool,
    ) -> Vec<(&'static str, &'static str)> {
        defaults(
            |key| {
                environment
                    .iter()
                    .find(|(name, _)| *name == key)
                    .map(|(_, value)| OsString::from(value))
            },
            nvidia_driver,
            aarch64_linux,
            kiosk,
            force_software,
        )
    }

    fn settings_with_arch(
        environment: &[(&str, &str)],
        nvidia_driver: bool,
        aarch64_linux: bool,
    ) -> Vec<(&'static str, &'static str)> {
        settings_with_options(environment, nvidia_driver, aarch64_linux, false, false)
    }

    fn settings_with(
        environment: &[(&str, &str)],
        nvidia_driver: bool,
    ) -> Vec<(&'static str, &'static str)> {
        settings_with_arch(environment, nvidia_driver, false)
    }

    fn settings(environment: &[(&str, &str)]) -> Vec<(&'static str, &'static str)> {
        settings_with(environment, false)
    }

    #[test]
    fn x11_and_xwayland_sessions_get_both_workarounds_without_arguments() {
        for environment in [
            vec![("DISPLAY", ":0")],
            vec![("DISPLAY", ":1"), ("WAYLAND_DISPLAY", "wayland-0")],
        ] {
            assert_eq!(
                settings(&environment),
                vec![
                    ("WEBKIT_DISABLE_DMABUF_RENDERER", "1"),
                    ("GDK_BACKEND", "x11,wayland"),
                ]
            );
        }
    }

    #[test]
    fn nvidia_wayland_sessions_keep_the_native_wayland_backend() {
        assert_eq!(
            settings_with(&[("DISPLAY", ":1"), ("WAYLAND_DISPLAY", "wayland-0")], true),
            vec![("WEBKIT_DISABLE_DMABUF_RENDERER", "1")]
        );
    }

    #[test]
    fn aarch64_wayland_sessions_keep_dmabuf_prefer_wayland_and_disable_at_spi() {
        let expected = vec![
            ("GDK_BACKEND", "wayland"),
            ("NO_AT_BRIDGE", "1"),
            ("GTK_A11Y", "none"),
            ("WEBKIT_SKIA_GPU_PAINTING_THREADS", "2"),
            ("WEBKIT_SKIA_CPU_PAINTING_THREADS", "2"),
        ];
        assert_eq!(
            settings_with_arch(
                &[("DISPLAY", ":0"), ("WAYLAND_DISPLAY", "wayland-0")],
                false,
                true,
            ),
            expected
        );
        assert_eq!(
            settings_with_arch(&[("WAYLAND_DISPLAY", "wayland-0")], false, true),
            expected
        );
    }

    #[test]
    fn aarch64_software_flag_disables_dmabuf_renderer() {
        assert_eq!(
            settings_with_options(&[("WAYLAND_DISPLAY", "wayland-0")], false, true, true, true),
            vec![
                ("WEBKIT_DISABLE_DMABUF_RENDERER", "1"),
                ("GDK_BACKEND", "wayland"),
                ("NO_AT_BRIDGE", "1"),
                ("GTK_A11Y", "none"),
                ("WEBKIT_SKIA_GPU_PAINTING_THREADS", "2"),
                ("WEBKIT_SKIA_CPU_PAINTING_THREADS", "2"),
            ]
        );
    }

    #[test]
    fn aarch64_x11_sessions_keep_dmabuf_and_prefer_x11() {
        assert_eq!(
            settings_with_arch(&[("DISPLAY", ":0")], false, true),
            vec![
                ("GDK_BACKEND", "x11,wayland"),
                ("NO_AT_BRIDGE", "1"),
                ("GTK_A11Y", "none"),
                ("WEBKIT_SKIA_GPU_PAINTING_THREADS", "2"),
                ("WEBKIT_SKIA_CPU_PAINTING_THREADS", "2"),
            ]
        );
    }

    #[test]
    fn nvidia_x11_sessions_still_prefer_x11() {
        for environment in [
            vec![("DISPLAY", ":0")],
            vec![("DISPLAY", ":0"), ("WAYLAND_DISPLAY", "")],
        ] {
            assert_eq!(
                settings_with(&environment, true),
                vec![
                    ("WEBKIT_DISABLE_DMABUF_RENDERER", "1"),
                    ("GDK_BACKEND", "x11,wayland"),
                ]
            );
        }
    }

    #[test]
    fn pure_wayland_and_headless_sessions_do_not_force_x11() {
        for environment in [
            vec![],
            vec![("WAYLAND_DISPLAY", "wayland-0")],
            vec![("DISPLAY", ""), ("WAYLAND_DISPLAY", "wayland-0")],
        ] {
            assert_eq!(
                settings(&environment),
                vec![("WEBKIT_DISABLE_DMABUF_RENDERER", "1")]
            );
        }
    }

    #[test]
    fn explicit_backend_does_not_disable_the_independent_webkit_fix() {
        assert_eq!(
            settings(&[("DISPLAY", ":0"), ("GDK_BACKEND", "wayland")]),
            vec![("WEBKIT_DISABLE_DMABUF_RENDERER", "1")]
        );
    }

    #[test]
    fn explicit_renderer_does_not_disable_the_independent_backend_fix() {
        assert_eq!(
            settings(&[("DISPLAY", ":0"), ("WEBKIT_DISABLE_DMABUF_RENDERER", "0")]),
            vec![("GDK_BACKEND", "x11,wayland")]
        );
    }

    #[test]
    fn explicit_overrides_and_inherited_defaults_are_preserved() {
        for nvidia_driver in [false, true] {
            for aarch64_linux in [false, true] {
                for (backend, renderer) in [("wayland", "0"), ("x11,wayland", "1"), ("", "")] {
                    assert!(settings_with_arch(
                        &[
                            ("DISPLAY", ":0"),
                            ("GDK_BACKEND", backend),
                            ("WEBKIT_DISABLE_DMABUF_RENDERER", renderer),
                            ("NO_AT_BRIDGE", "0"),
                            ("GTK_A11Y", "atk"),
                            ("WEBKIT_SKIA_GPU_PAINTING_THREADS", "4"),
                            ("WEBKIT_SKIA_CPU_PAINTING_THREADS", "4"),
                        ],
                        nvidia_driver,
                        aarch64_linux,
                    )
                    .is_empty());
                }
            }
        }
    }
}
