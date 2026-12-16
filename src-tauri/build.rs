fn main() {
    let manifest = tauri_build::AppManifest::new().commands(&[
        "show_page",
        "hide_page",
        "close_page",
        "set_bounds",
        "page_back",
        "page_forward",
        "manage_extensions",
    ]);

    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(manifest))
        .expect("could not build Weblet");
}
