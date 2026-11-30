fn main() {
    copy_sideloaded_conpty();
    embed_test_manifest();
    // tauri-build's own app manifest is dropped: `embed_test_manifest` links one into every
    // target (bin and test exes), and two manifests in one exe fail to link (LNK1123).
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .windows_attributes(tauri_build::WindowsAttributes::new_without_app_manifest()),
    )
    .expect("tauri-build failed")
}

/// `cargo test --lib` exes get no application manifest, so comctl32 v5 loads and
/// the window code's TaskDialogIndirect import fails with 0xc0000139.
fn embed_test_manifest() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("windows") {
        return;
    }
    println!("cargo:rustc-link-arg=/MANIFEST:EMBED");
    println!("cargo:rustc-link-arg=/MANIFESTDEPENDENCY:type='win32' name='Microsoft.Windows.Common-Controls' version='6.0.0.0' processorArchitecture='*' publicKeyToken='6595b64144ccf1df' language='*'");
}

/// Puts `conpty/` (see its README) next to the built `flowcode.exe`, so
/// `tauri dev` / `cargo run` get the same ConPTY a release install does.
/// Best-effort: a running dev instance keeps `OpenConsole.exe` locked, and
/// failing the whole build over that would be worse than keeping the copy
/// that's already there.
fn copy_sideloaded_conpty() {
    println!("cargo:rerun-if-changed=conpty");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("windows") {
        return;
    }
    let out_dir = std::path::PathBuf::from(std::env::var("OUT_DIR").unwrap());
    // OUT_DIR is target/<profile>/build/<crate>-<hash>/out
    let Some(profile_dir) = out_dir.ancestors().nth(3) else { return };
    for rel in ["conpty.dll", "x64/OpenConsole.exe"] {
        let dest = profile_dir.join(rel);
        if let Some(parent) = dest.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let _ = std::fs::copy(std::path::Path::new("conpty").join(rel), dest);
    }
}
