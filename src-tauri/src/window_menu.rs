//! The system's window menu on a right-click on Crabshell's own title bar (logo row, window
//! buttons; Settings → Display → Title bar): what a right-click on a normal title bar shows.
//!
//! - Windows: the window's system menu (as with Alt+Space): restore, move, size, minimize,
//!   maximize, close. The chosen entry is sent back to the window as WM_SYSCOMMAND.
//! - Linux: GTK asks the window manager to show its own menu (Wayland: xdg_toplevel
//!   show_window_menu, X11: _GTK_SHOW_WINDOW_MENU); KWin's menu has "Keep above others",
//!   desktops and more. Window managers without such a menu show nothing.
//!
//! Without `async`, Tauri runs the command on the main thread, which owns the window: GTK must be
//! called there, and Windows' menu runs its own message loop there until it closes.

/// Logical position of the menu inside the window (where the right-click was).
fn valid_position(x: f64, y: f64) -> bool {
    x.is_finite() && y.is_finite() && (0.0..=20_000.0).contains(&x) && (0.0..=20_000.0).contains(&y)
}

#[tauri::command]
pub(crate) fn show_window_menu(window: tauri::WebviewWindow, x: f64, y: f64) -> Result<(), String> {
    if !valid_position(x, y) {
        return Err("Invalid menu position".to_string());
    }
    show(&window, x, y)
}

#[cfg(target_os = "linux")]
fn show(window: &tauri::WebviewWindow, x: f64, y: f64) -> Result<(), String> {
    use gtk::{
        gdk,
        glib::translate::{ToGlibPtr, ToGlibPtrMut},
        prelude::*,
    };
    let unavailable = || "The window menu is not available".to_string();
    let gtk_window = window.gtk_window().map_err(|_| unavailable())?;
    let gdk_window = gtk_window.window().ok_or_else(unavailable)?;
    let pointer = gdk_window
        .display()
        .default_seat()
        .and_then(|seat| seat.pointer())
        .ok_or_else(unavailable)?;
    let (_, origin_x, origin_y) = gdk_window.origin();

    // GDK wants the button press that opened the menu. The click reached the webview, not us, so
    // a press is built here: same seat (Wayland then uses that seat's last press serial, which is
    // this click), window and coordinates.
    let mut event = gdk::Event::new(gdk::EventType::ButtonPress);
    event.set_device(Some(&pointer));
    // SAFETY: `event` is a GdkEventButton (created with ButtonPress above), so writing its
    // `button` fields is valid. The window reference from `to_glib_full` belongs to the event,
    // which releases it when it is freed (gdk_event_free).
    unsafe {
        let raw: *mut gdk::ffi::GdkEvent = event.to_glib_none_mut().0;
        let button = &mut (*raw).button;
        button.window = ToGlibPtr::<*mut gdk::ffi::GdkWindow>::to_glib_full(&gdk_window);
        button.time = gtk::current_event_time();
        button.button = 3;
        button.x = x;
        button.y = y;
        button.x_root = f64::from(origin_x) + x;
        button.y_root = f64::from(origin_y) + y;
    }
    // false means the window manager has no such menu; nothing to do then.
    let _ = gdk_window.show_window_menu(&mut event);
    Ok(())
}

#[cfg(windows)]
fn show(window: &tauri::WebviewWindow, x: f64, y: f64) -> Result<(), String> {
    use windows_sys::Win32::{
        Foundation::HWND,
        UI::WindowsAndMessaging::{
            EnableMenuItem, GetSystemMenu, IsZoomed, PostMessageW, SetMenuDefaultItem,
            TrackPopupMenu, MF_BYCOMMAND, MF_ENABLED, MF_GRAYED, SC_CLOSE, SC_MAXIMIZE, SC_MOVE,
            SC_RESTORE, SC_SIZE, TPM_LEFTALIGN, TPM_RETURNCMD, TPM_TOPALIGN, WM_SYSCOMMAND,
        },
    };
    let unavailable = || "The window menu is not available".to_string();
    let hwnd: HWND = window.hwnd().map_err(|_| unavailable())?.0 as HWND;
    let origin = window.inner_position().map_err(|_| unavailable())?;
    let scale = window.scale_factor().map_err(|_| unavailable())?;
    // Logical position inside the window → physical screen coordinates.
    let screen_x = origin.x + (x * scale).round() as i32;
    let screen_y = origin.y + (y * scale).round() as i32;

    // SAFETY: `hwnd` is this window's live handle, used on the thread that owns it; the system
    // menu belongs to the window and is not destroyed here.
    unsafe {
        let menu = GetSystemMenu(hwnd, 0);
        if menu.is_null() {
            return Err(unavailable());
        }
        // A menu shown this way does not update itself: enable what fits the window's state.
        let maximized = IsZoomed(hwnd) != 0;
        let state = |enabled: bool| MF_BYCOMMAND | if enabled { MF_ENABLED } else { MF_GRAYED };
        EnableMenuItem(menu, SC_RESTORE, state(maximized));
        EnableMenuItem(menu, SC_MOVE, state(!maximized));
        EnableMenuItem(menu, SC_SIZE, state(!maximized));
        EnableMenuItem(menu, SC_MAXIMIZE, state(!maximized));
        SetMenuDefaultItem(menu, SC_CLOSE, 0);
        let command = TrackPopupMenu(
            menu,
            TPM_RETURNCMD | TPM_LEFTALIGN | TPM_TOPALIGN,
            screen_x,
            screen_y,
            0,
            hwnd,
            std::ptr::null(),
        );
        if command != 0 {
            PostMessageW(hwnd, WM_SYSCOMMAND, command as usize, 0);
        }
    }
    Ok(())
}

#[cfg(not(any(target_os = "linux", windows)))]
fn show(_window: &tauri::WebviewWindow, _x: f64, _y: f64) -> Result<(), String> {
    Err("The window menu is not available".to_string())
}

#[cfg(test)]
mod tests {
    use super::valid_position;

    #[test]
    fn menu_positions_are_finite_and_inside_reasonable_bounds() {
        assert!(valid_position(12.0, 32.0));
        assert!(valid_position(0.0, 0.0));
        assert!(!valid_position(-1.0, 10.0));
        assert!(!valid_position(f64::NAN, 10.0));
        assert!(!valid_position(10.0, f64::INFINITY));
        assert!(!valid_position(50_000.0, 10.0));
    }
}
