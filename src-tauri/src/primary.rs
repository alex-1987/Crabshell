//! Primary selection (Linux): the text that was selected last, pasted with a middle click.
//! Crabshell pastes it itself, because the WebView's own middle-click paste only works when
//! xterm's hidden text field happens to lie under the mouse (often only the second click).

/// Text of the primary selection; empty when there is none, and always on other systems.
#[tauri::command]
pub async fn read_primary_selection(app: tauri::AppHandle) -> Result<String, String> {
    #[cfg(target_os = "linux")]
    {
        const FAILED: &str = "Could not read the selection";
        let (sender, receiver) = std::sync::mpsc::channel();
        // GTK only works on the main thread.
        app.run_on_main_thread(move || {
            let clipboard = gtk::Clipboard::get(&gtk::gdk::SELECTION_PRIMARY);
            let text = clipboard.wait_for_text().map(|text| text.to_string());
            let _ = sender.send(text.unwrap_or_default());
        })
        .map_err(|_| FAILED.to_string())?;
        tauri::async_runtime::spawn_blocking(move || receiver.recv())
            .await
            .map_err(|_| FAILED.to_string())?
            .map_err(|_| FAILED.to_string())
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = app;
        Ok(String::new())
    }
}
