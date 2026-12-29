use std::path::PathBuf;

#[path = "build_channel.rs"]
mod build_channel;

fn main() {
    apply_build_channel();
    tauri_build::build();
}

/// The build channel (#1084), from `LASTERM_CHANNEL`: compiled in as
/// `LASTERM_BUILD_CHANNEL`, and merged into the Tauri configuration, so the
/// identifier, product name and window title follow it on every build path, a
/// plain `cargo build` and `tauri build --config ...` included.
fn apply_build_channel() {
    println!("cargo:rerun-if-env-changed=LASTERM_CHANNEL");
    println!("cargo:rerun-if-env-changed=TAURI_CONFIG");
    let channel =
        build_channel::channel_from_value(std::env::var("LASTERM_CHANNEL").ok().as_deref());
    println!("cargo:rustc-env=LASTERM_BUILD_CHANNEL={channel}");

    let manifest_dir =
        PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").expect("cargo sets CARGO_MANIFEST_DIR"));
    let base_path = manifest_dir.join("tauri.conf.json");
    #[expect(
        clippy::disallowed_methods,
        reason = "the crate's own tauri.conf.json, which is no protected file"
    )]
    let base_text = std::fs::read_to_string(&base_path).expect("read tauri.conf.json");
    let base: serde_json::Value =
        serde_json::from_str(&base_text).expect("tauri.conf.json is JSON");
    let cli = std::env::var("TAURI_CONFIG").ok();
    let merged = build_channel::merge_channel_config(cli.as_deref(), &base, channel)
        .unwrap_or_else(|error| panic!("{error}"));
    // tauri-build and the ACL build read it in this process; the context macro
    // reads it while the crate compiles.
    std::env::set_var("TAURI_CONFIG", &merged);
    println!("cargo:rustc-env=TAURI_CONFIG={merged}");
}
