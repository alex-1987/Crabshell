import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useEffect, useState, type MouseEvent as ReactMouseEvent } from "react";
import { t } from "./i18n";

/**
 * Minimize, maximize and close for Crabshell's own title bar (Settings → Display → Title bar).
 * Shows nothing while the window has the desktop's title bar, so there is never a window
 * without a close button. Closing goes through onCloseRequested (confirmation in TabsApp).
 */
/** Whether the window uses Crabshell's own title bar; the backend knows how it created it. */
export function useOwnTitleBar(): boolean {
  const [own, setOwn] = useState(false);
  useEffect(() => {
    let mounted = true;
    void invoke<boolean>("own_title_bar").then((value) => { if (mounted) setOwn(value); }).catch(() => undefined);
    return () => { mounted = false; };
  }, []);
  return own;
}

/**
 * Right-click on Crabshell's own title bar (logo row, window buttons): the system's window menu
 * at the mouse, as on a normal title bar. Does nothing with the desktop's title bar.
 */
export function openSystemMenu(event: ReactMouseEvent): void {
  event.preventDefault();
  void invoke("show_window_menu", { x: Math.max(0, event.clientX), y: Math.max(0, event.clientY) }).catch(() => undefined);
}

export default function WindowControls() {
  const [undecorated, setUndecorated] = useState(false);
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    const appWindow = getCurrentWindow();
    let unlisten: (() => void) | undefined;
    let mounted = true;
    const update = () => void appWindow.isMaximized().then((value) => { if (mounted) setMaximized(value); }).catch(() => undefined);
    // The backend knows how it created the window (isDecorated is not reliable on every desktop).
    void invoke<boolean>("own_title_bar").then((own) => {
      if (!mounted) return;
      setUndecorated(own);
      if (!own) return;
      update();
      void appWindow.onResized(update).then((stop) => {
        if (mounted) unlisten = stop;
        else stop();
      });
    }).catch(() => undefined);
    return () => {
      mounted = false;
      unlisten?.();
    };
  }, []);

  if (!undecorated) return null;
  const appWindow = getCurrentWindow();
  const maximizeLabel = maximized ? t("window.restore") : t("window.maximize");
  return (
    <div className="window-controls">
      <button aria-label={t("window.minimize")} className="window-control" onClick={() => void appWindow.minimize()} title={t("window.minimize")} type="button">
        <svg aria-hidden="true" viewBox="0 0 10 10"><path d="M0 5.5h10" /></svg>
      </button>
      <button aria-label={maximizeLabel} className="window-control" onClick={() => void appWindow.toggleMaximize()} title={maximizeLabel} type="button">
        {maximized
          ? <svg aria-hidden="true" viewBox="0 0 10 10"><path d="M2.5 2.5V.5h7v7h-2M.5 2.5h7v7h-7z" /></svg>
          : <svg aria-hidden="true" viewBox="0 0 10 10"><path d="M.5.5h9v9h-9z" /></svg>}
      </button>
      <button aria-label={t("window.close")} className="window-control window-control-close" onClick={() => void appWindow.close()} title={t("window.close")} type="button">
        <svg aria-hidden="true" viewBox="0 0 10 10"><path d="M.5.5l9 9M9.5.5l-9 9" /></svg>
      </button>
    </div>
  );
}
