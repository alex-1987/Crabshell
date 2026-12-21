import { Channel, invoke } from "@tauri-apps/api/core";
import { readText, writeText } from "@tauri-apps/plugin-clipboard-manager";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { builtinAppearance, resolveAppearance, terminalTheme } from "./appearance";
import { t, translateBackend } from "./i18n";
import { DEFAULT_TERMINAL_FONT, fontStack } from "./fonts";
import { NO_TAB_COLOR, serverAddress } from "./labels";
import { decodeOsc52, encodeOsc52 } from "./osc52";
import type { ProxyConfig } from "./proxy";
import { enableTerminalLinks } from "./links";
import { dirFromOsc7, dirFromTitle } from "./terminalCwd";
import { comboFromEvent, KEY_ACTIONS, primaryCombo, resolveKeybindings, type KeyAction, type Keybindings } from "./keybindings";
import type { Appearance, ClipboardReadMode, PendingClipboardRead, PendingPaste, SavedHost, SessionEvent, SessionStatus, SplitDirection, SplitTarget, TabKind, TerminalContextMenu, TerminalPaneState, TerminalSnapshot, TerminalTab } from "./terminalTypes";

const initialSnapshot: TerminalSnapshot = { tabs: [], activeTabId: null, pendingPaste: null, contextMenu: null, pendingClipboardRead: null };

type ClipboardPreferences = {
  copyOnSelect: boolean;
  confirmMultilinePaste: boolean;
  forceMouseSelection: boolean;
  allowClipboardWrite: boolean;
  clipboardRead: ClipboardReadMode;
};

/** write_to_session accepts at most 64 KiB per call. */
const MAX_WRITE_BYTES = 32 * 1024;
/** Each tab holds at most this many panes for now. */
const MAX_PANES = 2;
/** Same limit as the backend (session.json). */
export const MAX_TAB_TITLE_CHARS = 64;
/** Per-tab zoom (Ctrl+Plus / Ctrl+Minus) in font pixels on top of the design's font size. */
const MIN_ZOOM = -8;
const MAX_ZOOM = 16;
const MIN_FONT_SIZE = 6;
export const MIN_SPLIT_RATIO = 0.15;
export const MAX_SPLIT_RATIO = 0.85;

/** A text field outside the terminals has the keyboard focus. */
function isEditingText(): boolean {
  const active = document.activeElement;
  return active instanceof HTMLElement && !active.closest(".xterm") && active.matches("input, textarea, select, [contenteditable='true']");
}

/** Live objects of one pane: its xterm instance and its session. */
type PaneRuntime = {
  tabId: string;
  terminal: Terminal;
  fitAddon: FitAddon;
  element: HTMLElement | null;
  observer: ResizeObserver | null;
  opened: boolean;
  sessionId: string | null;
  connectPromise: Promise<void> | null;
  closing: boolean;
  selectionTimer: number | null;
  /** The user allowed OSC 52 clipboard reads for the current session. */
  clipboardReadAllowed: boolean;
  /** The user chose "don't ask again in this session" for multiline pastes. */
  multilinePasteAllowed: boolean;
  /** Keeps terminal input in order, e.g. a pasted snippet before the Enter that runs it. */
  writeChain: Promise<void>;
  /**
   * The session starts on the first fit, i.e. once the terminal is visible and has its real size.
   * Started earlier, programs such as fastfetch format their output for 80 columns and it wraps
   * badly after the resize. Tabs restored in the background therefore connect when first shown.
   */
  startOnFit: boolean;
  /** First output of the current session (0 = none yet); tells a lost session from a failed start. */
  firstOutputAt: number;
  /** A session of this pane ever showed output: a reconnect keeps it on screen instead of clearing. */
  hadOutput: boolean;
  /** Automatic reconnect attempts in a row since the session was lost. */
  reconnectAttempts: number;
  reconnectTimer: number | null;
  /** The shell reports its folder with OSC 7; titles are then not used for it. */
  cwdFromOsc7: boolean;
};

/** OpenSSH's exit code for "connection lost" and "could not connect". */
const SSH_CONNECTION_ERROR = 255;
/** A session that showed output for this long was really established (not a failed start). */
const ESTABLISHED_MS = 10_000;
/**
 * Written before a reconnect instead of a full reset: default colors and charset, no scroll
 * region, mouse reporting and bracketed paste off, normal cursor keys and keypad, visible cursor,
 * line wrap on. The scroll region and origin mode resets move the cursor to the top left, so
 * the cursor is put back afterwards (see connectPane).
 */
const RECONNECT_MODE_RESET = "\x1b[0m\x1b(B\x1b[r\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1005l\x1b[?1006l\x1b[?1015l\x1b[?2004l\x1b[?1l\x1b>\x1b[?25h\x1b[?7h\x1b[?6l";
/**
 * Leaves the alternate screen of a full-screen program (micro, htop). Only sent when it is active:
 * xterm also moves the cursor back to a saved position, which would overwrite the old output.
 */
const LEAVE_ALTERNATE_SCREEN = "\x1b[?1049l";
/** Output for this long after a reconnect means the server answered: the lost marker goes away. */
const ANSWERED_MS = 2_000;
/** Waits before the automatic reconnect attempts; the last one repeats. */
const RECONNECT_DELAYS_MS = [5_000, 10_000, 20_000, 30_000];
const MAX_RECONNECT_ATTEMPTS = 10;

/** Copies the active pane's fields onto the tab, so tab-level UI shows the focused pane. */
function withActivePane(tab: TerminalTab): TerminalTab {
  const active = tab.panes.find((pane) => pane.id === tab.activePaneId) ?? tab.panes[0];
  return {
    ...tab,
    activePaneId: active.id,
    kind: active.kind,
    title: active.title,
    server: active.server,
    status: active.status,
    connectionLost: active.connectionLost,
    notice: active.notice,
    appearance: active.appearance,
    // Broadcast needs a second pane; closing or detaching one ends it.
    broadcast: tab.broadcast && tab.panes.length > 1,
  };
}

/**
 * Answers the terminal sends on its own (cursor position, device attributes, focus and mouse
 * reports, OSC/DCS replies). They belong to the pane that was asked, never to a broadcast.
 */
function isTerminalReport(data: string): boolean {
  return /^\x1b\[[?>]?[\d;]*[Rcn]$/.test(data)
    || /^\x1b\[[IO]$/.test(data)
    || /^\x1b\[<[\d;]+[Mm]$/.test(data)
    || data.startsWith("\x1b[M")
    || data.startsWith("\x1b]")
    || data.startsWith("\x1bP");
}

/** A new tab around one pane, without a custom name, color or zoom. */
function newTab(id: string, pane: TerminalPaneState): TerminalTab {
  return withActivePane({ ...pane, id, panes: [pane], split: null, splitRatio: 0.5, activePaneId: pane.id, customTitle: "", customColor: "", fontZoom: 0, broadcast: false });
}

/** Linux has a primary selection that a middle click pastes. */
const HAS_PRIMARY_SELECTION = /Linux/.test(navigator.userAgent);

class TerminalStore {
  private tabs: TerminalTab[] = [];
  private activeTabId: string | null = null;
  /** Keyed by pane id. */
  private runtimes = new Map<string, PaneRuntime>();
  private listeners = new Set<() => void>();
  private snapshot = initialSnapshot;
  private proxy: ProxyConfig | null = null;
  private autoReconnect = true;
  /** File browser (SFTP) on: the menu offers "Open folder in the file browser". */
  private filesEnabled = true;
  /** Seconds between SSH keepalives; null when switched off. */
  private keepaliveSeconds: number | null = 10;
  private clipboardPreferences: ClipboardPreferences = {
    copyOnSelect: true,
    confirmMultilinePaste: true,
    forceMouseSelection: false,
    allowClipboardWrite: true,
    clipboardRead: "ask",
  };
  private pendingPaste: PendingPaste | null = null;
  private snippetShortcutHandler: (() => void) | null = null;
  private openFolderHandler: ((paneId: string, dir: string) => void) | null = null;
  private sidebarShortcutHandler: (() => void) | null = null;
  private newTabShortcutHandler: (() => void) | null = null;
  private splitShortcutHandler: ((direction: SplitDirection, at: { x: number; y: number } | null) => void) | null = null;
  private contextMenu: TerminalContextMenu | null = null;
  private pendingClipboardRead: (PendingClipboardRead & { target: string }) | null = null;
  private appearances: Appearance[] = [builtinAppearance];
  private terminalFont = DEFAULT_TERMINAL_FONT;
  private defaultAppearanceId = builtinAppearance.id;
  private localAppearanceId = "";
  private bindings = resolveKeybindings(undefined);
  /** Combo string (see comboFromEvent) → action. */
  private keyMap = new Map<string, KeyAction>();

  constructor() {
    this.setKeybindings(undefined);
    // Back online (WLAN switched, laptop woke up): pending reconnects need not wait.
    window.addEventListener("online", () => {
      for (const [paneId, runtime] of this.runtimes) {
        if (runtime.reconnectTimer !== null) this.reconnectNow(paneId);
      }
    });
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): TerminalSnapshot => this.snapshot;

  /** Called when Ctrl+Shift+S is pressed inside a terminal. */
  /** "Open folder in the file browser" from the terminal menu. */
  onOpenFolder(handler: ((paneId: string, dir: string) => void) | null): void {
    this.openFolderHandler = handler;
  }

  private setCwd(paneId: string, cwd: string): void {
    if (this.paneState(paneId)?.cwd !== cwd) this.updatePane(paneId, { cwd });
  }

  onSnippetShortcut(handler: (() => void) | null): void {
    this.snippetShortcutHandler = handler;
  }

  /** Ctrl+Shift+B (by default): show or hide the server sidebar. */
  onSidebarShortcut(handler: (() => void) | null): void {
    this.sidebarShortcutHandler = handler;
  }

  /** Ctrl+Shift+N (by default): choose what a new tab opens. */
  onNewTabShortcut(handler: (() => void) | null): void {
    this.newTabShortcutHandler = handler;
  }

  /** Optional: lets the UI handle the split shortcuts; without it they split with the same target. */
  onSplitShortcut(handler: ((direction: SplitDirection, at: { x: number; y: number } | null) => void) | null): void {
    this.splitShortcutHandler = handler;
  }

  // ---------------------------------------------------------------- lookups

  private tabOf(paneId: string): TerminalTab | undefined {
    return this.tabs.find((tab) => tab.panes.some((pane) => pane.id === paneId));
  }

  private paneState(paneId: string): TerminalPaneState | undefined {
    return this.tabOf(paneId)?.panes.find((pane) => pane.id === paneId);
  }

  /** The focused pane of the active tab. */
  private activePaneId(): string | null {
    const tab = this.tabs.find((item) => item.id === this.activeTabId);
    return tab?.activePaneId ?? null;
  }

  private activePaneOfTab(tabId: string): string | null {
    return this.tabs.find((tab) => tab.id === tabId)?.activePaneId ?? null;
  }

  // ---------------------------------------------------------------- context menu

  closeContextMenu(focus = true): void {
    const menu = this.contextMenu;
    if (!menu) return;
    this.contextMenu = null;
    this.publish();
    if (focus) this.runtimes.get(menu.paneId)?.terminal.focus();
  }

  runContextAction(action: "copy" | "paste" | "selectAll" | "snippets" | "saveOutput" | "openFolder" | "broadcast" | "splitRow" | "splitColumn" | "closePane"): void {
    const menu = this.contextMenu;
    if (!menu) return;
    const keepsFocus = action === "copy" || action === "paste" || action === "selectAll";
    this.closeContextMenu(keepsFocus);
    const runtime = this.runtimes.get(menu.paneId);
    if (!runtime) return;
    this.focusPane(menu.paneId);
    if (action === "copy") void this.copySelection(menu.paneId);
    else if (action === "paste") void this.pasteFromClipboard(menu.paneId);
    else if (action === "selectAll") runtime.terminal.selectAll();
    else if (action === "splitRow" || action === "splitColumn") this.requestSplit(action === "splitRow" ? "row" : "column", { x: menu.x, y: menu.y });
    else if (action === "closePane") void this.closePane(menu.paneId);
    else if (action === "saveOutput") void this.saveOutput(menu.paneId);
    else if (action === "broadcast") this.toggleBroadcast(runtime.tabId);
    else if (action === "openFolder") {
      const cwd = this.paneState(menu.paneId)?.cwd;
      if (cwd) this.openFolderHandler?.(menu.paneId, cwd);
    }
    else this.snippetShortcutHandler?.();
  }

  /**
   * "Save output…": the pane's text (scrollback included, without colors) into a file the user
   * picks. Rows that only wrap because of the terminal width are joined again. Full-screen
   * programs (htop, vim) draw on a second screen; the shell output below them is saved.
   */
  async saveOutput(paneId: string): Promise<void> {
    const runtime = this.runtimes.get(paneId);
    const pane = this.paneState(paneId);
    const tab = this.tabOf(paneId);
    if (!runtime || !pane || !tab) return;
    const buffer = runtime.terminal.buffer.normal;
    const lines: string[] = [];
    for (let row = 0; row < buffer.length; row += 1) {
      const line = buffer.getLine(row);
      if (!line) continue;
      const text = line.translateToString(true);
      if (line.isWrapped && lines.length) lines[lines.length - 1] += text;
      else lines.push(text);
    }
    while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
    const now = new Date();
    const pad = (value: number) => String(value).padStart(2, "0");
    const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}-${pad(now.getMinutes())}`;
    const name = tab.customTitle || (pane.kind === "local" ? t("tabs.localShell") : pane.title) || "terminal";
    try {
      const saved = await invoke<string | null>("save_terminal_output", {
        fileName: `${name}-${stamp}`,
        title: t("menu.saveOutputTitle"),
        text: `${lines.join("\n")}\n`,
      });
      if (saved) this.updatePane(paneId, { notice: t("notice.outputSaved", { path: saved }) });
    } catch (error) {
      this.updatePane(paneId, { notice: t("notice.outputSaveFailed", { error: translateBackend(error) }) });
    }
  }

  private requestSplit(direction: SplitDirection, at: { x: number; y: number } | null): void {
    if (this.splitShortcutHandler) this.splitShortcutHandler(direction, at);
    else this.splitActiveTab(direction, { kind: "same" });
  }

  // ---------------------------------------------------------------- input, snippets, clipboard

  /** Whether the active pane has a connected session that can receive input. */
  canSendToActiveTab(): boolean {
    const paneId = this.activePaneId();
    return paneId !== null && this.canSendInput(paneId);
  }

  focusActiveTerminal(): void {
    const paneId = this.activePaneId();
    if (paneId) this.runtimes.get(paneId)?.terminal.focus();
  }

  /**
   * Pastes a snippet into the active pane (never sends it on its own). Trailing line
   * breaks are removed first; multiline snippets always need a confirmation, unless the
   * user chose "don't ask again in this session".
   * With `execute`, Enter is sent afterwards. Returns false when no session is connected.
   */
  insertSnippet(text: string, execute: boolean): boolean {
    const paneId = this.activePaneId();
    const trimmed = text.replace(/[\r\n]+$/, "");
    if (!paneId || !this.canSendInput(paneId)) {
      if (paneId) this.updatePane(paneId, { notice: t("notice.snippetNoSession") });
      return false;
    }
    if (!trimmed) return true;
    if (/[\r\n]/.test(trimmed) && !this.runtimes.get(paneId)?.multilinePasteAllowed) {
      this.pendingPaste = { tabId: this.tabOf(paneId)?.id ?? "", paneId, text: trimmed, source: "snippet", execute };
      this.publish();
      return true;
    }
    this.pasteNow(paneId, trimmed, execute);
    return true;
  }

  private pasteNow(paneId: string, text: string, execute: boolean): void {
    const runtime = this.runtimes.get(paneId);
    if (!runtime || !this.canSendInput(paneId)) return;
    // paste() applies bracketed paste mode and emits onData synchronously,
    // so the Enter below is queued after the pasted text.
    runtime.terminal.paste(text);
    if (execute) this.typeInput(paneId, "\r");
    runtime.terminal.focus();
  }

  /** Input from the user (keys, pastes, snippets): to every pane while the tab broadcasts. */
  private typeInput(paneId: string, data: string): void {
    const tab = this.tabOf(paneId);
    if (!tab?.broadcast || isTerminalReport(data)) {
      this.sendInput(paneId, data);
      return;
    }
    for (const pane of tab.panes) this.sendInput(pane.id, data);
  }

  /** Switches typing into all panes of a split tab on or off. */
  toggleBroadcast(tabId: string): void {
    const tab = this.tabs.find((item) => item.id === tabId);
    if (!tab || tab.panes.length < 2) return;
    this.tabs = this.tabs.map((item) => item.id === tabId ? { ...item, broadcast: !item.broadcast } : item);
    this.publish();
    if (tabId === this.activeTabId) this.focusActiveTerminal();
  }

  /** Sends input to the pane's session the same way keystrokes are sent. */
  private sendInput(paneId: string, data: string): void {
    const runtime = this.runtimes.get(paneId);
    const sessionId = runtime?.sessionId;
    if (!runtime || !sessionId || !this.canSendInput(paneId)) return;
    const bytes = new TextEncoder().encode(data);
    for (let offset = 0; offset < bytes.length; offset += MAX_WRITE_BYTES) {
      const chunk = bytes.slice(offset, offset + MAX_WRITE_BYTES);
      runtime.writeChain = runtime.writeChain
        .then(() => invoke<void>("write_to_session", chunk, { headers: { "x-session-id": sessionId } }))
        .catch((error: unknown) => this.updatePane(paneId, { notice: translateBackend(error) }));
    }
  }

  /** OSC 52 query from a program: answer per the user's setting, or ask first. */
  private handleClipboardRead(paneId: string, target: string): void {
    const runtime = this.runtimes.get(paneId);
    if (!runtime || !this.canSendInput(paneId)) return;
    const mode = this.clipboardPreferences.clipboardRead;
    if (mode === "never") {
      this.replyClipboard(paneId, target, "");
    } else if (mode === "always" || runtime.clipboardReadAllowed) {
      void this.replyWithClipboard(paneId, target);
    } else if (!this.pendingClipboardRead) {
      this.pendingClipboardRead = { tabId: runtime.tabId, paneId, target };
      this.publish();
    }
  }

  /** "deny" answers with an empty clipboard; "session" allows reads until the session ends. */
  answerClipboardRead(decision: "deny" | "session"): void {
    const pending = this.pendingClipboardRead;
    if (!pending) return;
    this.pendingClipboardRead = null;
    this.publish();
    const runtime = this.runtimes.get(pending.paneId);
    if (!runtime) return;
    if (decision === "deny") {
      this.replyClipboard(pending.paneId, pending.target, "");
    } else {
      runtime.clipboardReadAllowed = true;
      // Programs that wait (e.g. Neovim) get the answer now. micro gives up after 200 ms and
      // drops late answers, so the user presses Ctrl+V again; that one is answered at once.
      void this.replyWithClipboard(pending.paneId, pending.target);
      this.updatePane(pending.paneId, { notice: t("notice.clipboardReadAllowed") });
    }
    runtime.terminal.focus();
  }

  private async replyWithClipboard(paneId: string, target: string): Promise<void> {
    try {
      this.replyClipboard(paneId, target, (await readText()) ?? "");
    } catch (error) {
      this.replyClipboard(paneId, target, "");
      this.updatePane(paneId, { notice: t("notice.pasteFailed", { error: translateBackend(error) }) });
    }
  }

  private replyClipboard(paneId: string, target: string, text: string): void {
    // Terminated with ST (ESC + backslash): tcell (micro) does not accept BEL here.
    this.sendInput(paneId, encodeOsc52(target, text));
  }

  setClipboardPreferences(preferences: ClipboardPreferences): void {
    this.clipboardPreferences = preferences;
  }

  /** A short message in a pane (fades out), e.g. why a drop could not be uploaded. */
  showNotice(paneId: string, notice: string): void {
    this.updatePane(paneId, { notice });
  }

  setFilesEnabled(enabled: boolean): void {
    this.filesEnabled = enabled;
  }

  /** Reconnect SSH panes that lost their connection; switching it off stops pending reconnects. */
  setAutoReconnect(enabled: boolean): void {
    this.autoReconnect = enabled;
    if (!enabled) for (const paneId of this.runtimes.keys()) this.cancelReconnect(paneId);
  }

  /** SSH keepalive interval for new connections; null switches keepalives off. */
  setKeepalive(seconds: number | null): void {
    this.keepaliveSeconds = seconds;
  }

  /** Proxy for servers with "use proxy"; null connects them directly. Applies to new connections. */
  setProxy(proxy: ProxyConfig | null): void {
    this.proxy = proxy;
  }

  setAppearances(appearances: Appearance[], defaultAppearanceId: string, localAppearanceId: string): void {
    this.appearances = appearances;
    this.defaultAppearanceId = defaultAppearanceId;
    this.localAppearanceId = localAppearanceId;
    for (const tab of this.tabs) for (const pane of tab.panes) this.applyAppearance(pane.id);
  }

  /** Terminal font from Settings → Fonts ("" = default); applies to open terminals too. */
  setTerminalFont(name: string): void {
    const font = fontStack(name, DEFAULT_TERMINAL_FONT);
    if (font === this.terminalFont) return;
    this.terminalFont = font;
    for (const [paneId, runtime] of this.runtimes) {
      runtime.terminal.options.fontFamily = font;
      // Other glyph widths change the cell grid, so the PTY needs the new dimensions.
      requestAnimationFrame(() => this.fitPane(paneId));
    }
  }

  /** Ctrl+Plus / Ctrl+Minus: `step` font pixels for every pane of the tab; 0 resets. */
  zoomTab(tabId: string, step: number): void {
    const tab = this.tabs.find((item) => item.id === tabId);
    if (!tab) return;
    const fontZoom = step === 0 ? 0 : Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, tab.fontZoom + step));
    if (fontZoom === tab.fontZoom) return;
    this.tabs = this.tabs.map((item) => item.id === tabId ? { ...item, fontZoom } : item);
    for (const pane of tab.panes) this.applyAppearance(pane.id);
    this.publish();
  }

  /** The design's font size plus the tab zoom. */
  private fontSizeFor(tabId: string, appearance: Appearance): number {
    const zoom = this.tabs.find((tab) => tab.id === tabId)?.fontZoom ?? 0;
    return Math.max(MIN_FONT_SIZE, appearance.fontSize + zoom);
  }

  /** Keeps open panes in sync after server profiles were edited or removed. */
  updateServers(servers: SavedHost[]): void {
    for (const tab of this.tabs) {
      for (const pane of tab.panes) {
        if (!pane.server) continue;
        const updated = servers.find((server) => server.id === pane.server?.id);
        if (!updated) continue;
        this.updatePane(pane.id, { server: updated, title: this.serverTitle(updated) });
        this.applyAppearance(pane.id);
      }
    }
  }

  private applyAppearance(paneId: string): void {
    const pane = this.paneState(paneId);
    const runtime = this.runtimes.get(paneId);
    if (!pane || !runtime) return;
    const appearance = this.appearanceFor(pane.kind, pane.server);
    runtime.terminal.options.theme = terminalTheme(appearance);
    const fontSize = this.fontSizeFor(runtime.tabId, appearance);
    if (runtime.terminal.options.fontSize !== fontSize) {
      runtime.terminal.options.fontSize = fontSize;
      // A new font size changes the cell grid, so the PTY needs the new dimensions.
      requestAnimationFrame(() => this.fitPane(paneId));
    }
    if (pane.appearance !== appearance) this.updatePane(paneId, { appearance });
  }

  /** Copies the selection of a pane (default: the active one). */
  async copySelection(paneId: string | null = this.activePaneId()): Promise<void> {
    const runtime = paneId ? this.runtimes.get(paneId) : undefined;
    const selection = runtime?.terminal.getSelection();
    if (!paneId || !runtime || !selection) return;
    try {
      await writeText(selection);
      this.updatePane(paneId, { notice: t("notice.copied") });
    } catch (error) {
      this.updatePane(paneId, { notice: t("notice.copyFailed", { error: translateBackend(error) }) });
    }
  }

  /** Pastes the clipboard into a pane (default: the active one). */
  async pasteFromClipboard(paneId: string | null = this.activePaneId()): Promise<void> {
    const runtime = paneId ? this.runtimes.get(paneId) : undefined;
    if (!paneId || !runtime || runtime.closing) return;
    try {
      const text = await readText();
      if (text) this.pasteText(paneId, text);
    } catch (error) {
      this.updatePane(paneId, { notice: t("notice.pasteFailed", { error: translateBackend(error) }) });
    }
  }

  /** Routes every paste (shortcut, context menu, middle click) through the multiline check. */
  private pasteText(paneId: string, text: string): void {
    const runtime = this.runtimes.get(paneId);
    if (!runtime || runtime.closing || !text) return;
    if (!this.canSendInput(paneId)) {
      this.updatePane(paneId, { notice: t("notice.pasteNoSession") });
      return;
    }
    if (this.clipboardPreferences.confirmMultilinePaste && !runtime.multilinePasteAllowed && /[\r\n]/.test(text)) {
      this.pendingPaste = { tabId: runtime.tabId, paneId, text, source: "clipboard", execute: false };
      this.publish();
      return;
    }
    runtime.terminal.paste(text);
  }

  /** With `allowForSession`, further multiline pastes into this session are not asked again. */
  confirmPendingPaste(allowForSession = false): void {
    const pending = this.pendingPaste;
    if (!pending) return;
    this.pendingPaste = null;
    this.publish();
    const runtime = this.runtimes.get(pending.paneId);
    if (!runtime || runtime.closing) return;
    if (allowForSession) runtime.multilinePasteAllowed = true;
    if (this.canSendInput(pending.paneId)) {
      this.pasteNow(pending.paneId, pending.text, pending.execute);
    } else {
      this.updatePane(pending.paneId, { notice: t(pending.source === "snippet" ? "notice.snippetNoSession" : "notice.pasteNoSession") });
      runtime.terminal.focus();
    }
  }

  cancelPendingPaste(): void {
    const pending = this.pendingPaste;
    if (!pending) return;
    this.pendingPaste = null;
    this.publish();
    this.runtimes.get(pending.paneId)?.terminal.focus();
  }

  private canSendInput(paneId: string): boolean {
    const runtime = this.runtimes.get(paneId);
    const pane = this.paneState(paneId);
    return Boolean(runtime && !runtime.closing && runtime.sessionId && pane?.status === "connected");
  }

  private appearanceFor(kind: TabKind, server: SavedHost | null): Appearance {
    const preferredId = kind === "local" ? this.localAppearanceId : server?.appearanceId ?? "";
    return resolveAppearance(preferredId, this.appearances, this.defaultAppearanceId);
  }

  // ---------------------------------------------------------------- tabs and panes

  /** Opens a new tab running the user's local login shell. */
  openLocalShell(): string {
    return this.createTab(null);
  }

  /** Opens a new tab and connects it to the given server over SSH. */
  openServer(server: SavedHost): string {
    return this.createTab(server);
  }

  /** `server === null` creates a local shell tab. */
  private createTab(server: SavedHost | null): string {
    const id = crypto.randomUUID();
    this.tabs = [...this.tabs, newTab(id, this.createPane(id, server))];
    this.activateTab(id);
    return id;
  }

  /**
   * Splits the active tab: "row" puts the new pane on the right, "column" below.
   * A tab that is already split only changes its direction (two panes for now).
   * Returns the new pane id, or null when nothing was added.
   */
  splitActiveTab(direction: SplitDirection, target: SplitTarget): string | null {
    const tab = this.tabs.find((item) => item.id === this.activeTabId);
    return tab ? this.splitTab(tab.id, direction, target) : null;
  }

  splitTab(tabId: string, direction: SplitDirection, target: SplitTarget): string | null {
    const tab = this.tabs.find((item) => item.id === tabId);
    if (!tab) return null;
    if (tab.panes.length >= MAX_PANES) {
      this.setSplitDirection(tabId, direction);
      return null;
    }
    const source = tab.panes.find((pane) => pane.id === tab.activePaneId) ?? tab.panes[0];
    const server = target.kind === "server" ? target.server : target.kind === "local" ? null : source.server;
    const pane = this.createPane(tabId, server);
    this.tabs = this.tabs.map((item) => item.id === tabId
      ? withActivePane({ ...item, panes: [...item.panes, pane], split: direction, splitRatio: 0.5, activePaneId: pane.id })
      : item);
    this.publish();
    this.refitTab(tabId, pane.id);
    return pane.id;
  }

  /** Gives a tab its own name; an empty name goes back to the automatic title. */
  renameTab(tabId: string, title: string): void {
    const customTitle = [...title.replace(/[\u0000-\u001f\u007f]/g, "").trim()].slice(0, MAX_TAB_TITLE_CHARS).join("");
    this.patchTab(tabId, { customTitle });
  }

  /** Own color for a tab ("#rrggbb" or "none"); an empty value goes back to the design's tab color. */
  setTabColor(tabId: string, color: string): void {
    this.patchTab(tabId, { customColor: color === NO_TAB_COLOR ? NO_TAB_COLOR : /^#[0-9a-f]{6}$/i.test(color) ? color.toLowerCase() : "" });
  }

  /** Tab-level fields only (name, color); pane fields go through updatePane. */
  private patchTab(tabId: string, patch: Partial<Pick<TerminalTab, "customTitle" | "customColor">>): void {
    const tab = this.tabs.find((item) => item.id === tabId);
    if (!tab || Object.entries(patch).every(([key, value]) => tab[key as keyof typeof patch] === value)) return;
    this.tabs = this.tabs.map((item) => item.id === tabId ? { ...item, ...patch } : item);
    this.publish();
  }

  setSplitDirection(tabId: string, direction: SplitDirection): void {
    const tab = this.tabs.find((item) => item.id === tabId);
    if (!tab || tab.panes.length < 2 || tab.split === direction) return;
    this.tabs = this.tabs.map((item) => item.id === tabId ? { ...item, split: direction } : item);
    this.publish();
    this.refitTab(tabId);
  }

  /** Moves a tab to a new position in the tab strip (index in the list without the tab). */
  moveTab(tabId: string, toIndex: number): void {
    const index = this.tabs.findIndex((tab) => tab.id === tabId);
    if (index < 0) return;
    const rest = this.tabs.filter((tab) => tab.id !== tabId);
    const target = Math.max(0, Math.min(rest.length, toIndex));
    if (target === index) return;
    this.tabs = [...rest.slice(0, target), this.tabs[index], ...rest.slice(target)];
    this.publish();
  }

  /** Both tabs have a single pane, so they can be merged into one split tab. */
  canMergeTabs(sourceTabId: string, targetTabId: string): boolean {
    const source = this.tabs.find((tab) => tab.id === sourceTabId);
    const target = this.tabs.find((tab) => tab.id === targetTabId);
    return Boolean(source && target && source !== target && source.panes.length + target.panes.length <= MAX_PANES);
  }

  /**
   * Moves the source tab's terminal into the target tab as a split pane (drag and drop).
   * `first` puts it left/top, otherwise right/bottom. The session keeps running.
   */
  mergeTabs(sourceTabId: string, targetTabId: string, direction: SplitDirection, first: boolean): void {
    if (!this.canMergeTabs(sourceTabId, targetTabId)) return;
    const source = this.tabs.find((tab) => tab.id === sourceTabId)!;
    const moved = source.panes[0];
    const runtime = this.runtimes.get(moved.id);
    if (!runtime || runtime.closing) return;
    this.retargetPane(moved.id, runtime, targetTabId);
    this.tabs = this.tabs
      .filter((tab) => tab.id !== sourceTabId)
      .map((tab) => tab.id === targetTabId
        ? withActivePane({ ...tab, panes: first ? [moved, ...tab.panes] : [...tab.panes, moved], split: direction, splitRatio: 0.5, activePaneId: moved.id })
        : tab);
    this.activeTabId = targetTabId;
    this.publish();
    this.refitTab(targetTabId, moved.id);
  }

  /** Takes a pane out of a split tab and opens it as its own tab next to it; the session keeps running. */
  detachPane(paneId: string): void {
    const tab = this.tabOf(paneId);
    const runtime = this.runtimes.get(paneId);
    if (!tab || !runtime || tab.panes.length < 2) return;
    const pane = tab.panes.find((item) => item.id === paneId)!;
    const newTabId = crypto.randomUUID();
    this.retargetPane(paneId, runtime, newTabId);
    const remaining = tab.panes.filter((item) => item.id !== paneId);
    const index = this.tabs.findIndex((item) => item.id === tab.id);
    const updated = withActivePane({ ...tab, panes: remaining, split: null, activePaneId: remaining[0].id });
    this.tabs = [...this.tabs.slice(0, index), updated, newTab(newTabId, pane), ...this.tabs.slice(index + 1)];
    this.activateTab(newTabId);
  }

  /** A pane moves to another tab (merge, detach): its runtime and open requests follow it. */
  private retargetPane(paneId: string, runtime: PaneRuntime, tabId: string): void {
    runtime.tabId = tabId;
    if (this.pendingPaste?.paneId === paneId) this.pendingPaste = { ...this.pendingPaste, tabId };
    if (this.pendingClipboardRead?.paneId === paneId) this.pendingClipboardRead = { ...this.pendingClipboardRead, tabId };
    this.contextMenu = null;
  }

  /** Divider position; the ResizeObservers refit both panes. */
  setSplitRatio(tabId: string, ratio: number): void {
    const clamped = Math.min(MAX_SPLIT_RATIO, Math.max(MIN_SPLIT_RATIO, ratio));
    const tab = this.tabs.find((item) => item.id === tabId);
    if (!tab || Math.abs(tab.splitRatio - clamped) < 0.001) return;
    this.tabs = this.tabs.map((item) => item.id === tabId ? { ...item, splitRatio: clamped } : item);
    this.publish();
  }

  /** Makes a pane the focused one of its tab (click, focus, context menu). */
  focusPane(paneId: string, moveFocus = false): void {
    const tab = this.tabOf(paneId);
    if (!tab) return;
    if (tab.activePaneId !== paneId) {
      this.tabs = this.tabs.map((item) => item.id === tab.id ? withActivePane({ ...item, activePaneId: paneId }) : item);
      this.publish();
    }
    if (moveFocus) this.runtimes.get(paneId)?.terminal.focus();
  }

  private createPane(tabId: string, server: SavedHost | null): TerminalPaneState {
    const id = crypto.randomUUID();
    const kind: TabKind = server ? "ssh" : "local";
    const appearance = this.appearanceFor(kind, server);
    const terminal = new Terminal({
      allowProposedApi: false,
      cursorBlink: true,
      convertEol: false,
      fontFamily: this.terminalFont,
      fontSize: this.fontSizeFor(tabId, appearance),
      lineHeight: 1.35,
      scrollback: 4000,
      theme: terminalTheme(appearance),
    });
    const fitAddon = new FitAddon();
    terminal.loadAddon(fitAddon);
    // No WebGL addon: under WebKitGTK it drew missing or pixelated glyphs until a tab switch.

    const runtime: PaneRuntime = {
      tabId,
      terminal,
      fitAddon,
      element: null,
      observer: null,
      opened: false,
      sessionId: null,
      connectPromise: null,
      closing: false,
      selectionTimer: null,
      clipboardReadAllowed: false,
      multilinePasteAllowed: false,
      writeChain: Promise.resolve(),
      startOnFit: true,
      firstOutputAt: 0,
      hadOutput: false,
      reconnectAttempts: 0,
      reconnectTimer: null,
      cwdFromOsc7: false,
    };
    this.runtimes.set(id, runtime);
    terminal.attachCustomKeyEventHandler((event) => this.handleTerminalKey(event, id));
    // Web links: Ctrl+click opens them in the browser; hovering shows the address.
    enableTerminalLinks(terminal, {
      onHover: (url) => {
        if (terminal.element) terminal.element.title = url ? `${url}\n${t("links.hint")}` : "";
      },
      onError: (error) => this.updatePane(id, { notice: t("notice.linkFailed", { error: translateBackend(error) }) }),
    });
    // OSC 52: programs (micro with clipboard = terminal, vim, tmux, ...) set the clipboard.
    // The folder the shell is in: OSC 7, else the "user@host: dir" title of standard prompts.
    terminal.parser.registerOscHandler(7, (data) => {
      const dir = this.runtimes.get(id) === runtime ? dirFromOsc7(data) : null;
      if (dir) {
        runtime.cwdFromOsc7 = true;
        this.setCwd(id, dir);
      }
      return true;
    });
    terminal.onTitleChange((title) => {
      if (this.runtimes.get(id) !== runtime || runtime.cwdFromOsc7) return;
      const dir = dirFromTitle(title);
      if (dir) this.setCwd(id, dir);
    });
    terminal.parser.registerOscHandler(52, (data) => {
      if (this.runtimes.get(id) !== runtime) return true;
      const [rawTarget, payload] = data.split(";", 2);
      if (payload === "?") {
        // Only answer for plain selection targets; never echo arbitrary program input.
        this.handleClipboardRead(id, /^[cpqs0-7]{0,8}$/.test(rawTarget) && rawTarget ? rawTarget : "c");
        return true;
      }
      if (!this.clipboardPreferences.allowClipboardWrite) return true;
      const text = decodeOsc52(data);
      // An empty payload means "clear"; ignore it rather than wiping the user's clipboard.
      if (text) {
        void writeText(text)
          .then(() => this.updatePane(id, { notice: t("notice.programCopied") }))
          .catch((error: unknown) => this.updatePane(id, { notice: t("notice.copyFailed", { error: translateBackend(error) }) }));
      }
      return true;
    });
    terminal.onSelectionChange(() => {
      if (!this.clipboardPreferences.copyOnSelect) return;
      if (runtime.selectionTimer !== null) window.clearTimeout(runtime.selectionTimer);
      // Debounce so dragging a selection writes the clipboard once, not on every mouse move.
      runtime.selectionTimer = window.setTimeout(() => {
        runtime.selectionTimer = null;
        const selection = terminal.getSelection();
        if (selection && this.runtimes.get(id) === runtime) {
          void writeText(selection).catch((error: unknown) => {
            this.updatePane(id, { notice: t("notice.copyFailed", { error: translateBackend(error) }) });
          });
        }
      }, 150);
    });
    terminal.onData((data) => {
      if (this.runtimes.get(id) === runtime) this.typeInput(id, data);
    });

    return {
      id,
      kind,
      // Local panes get their (translated) title at render time.
      title: server ? this.serverTitle(server) : "",
      server,
      status: "disconnected",
      notice: "",
      reconnectAt: 0,
      reconnectAttempt: 0,
      connectionLost: false,
      cwd: "",
      appearance,
    };
  }

  activateTab(tabId: string): void {
    const tab = this.tabs.find((item) => item.id === tabId);
    if (!tab) return;
    this.activeTabId = tabId;
    this.publish();
    this.refitTab(tabId, tab.activePaneId);
  }

  /** Fits every pane of a tab after layout changes; optionally focuses one pane. */
  private refitTab(tabId: string, focusPaneId?: string): void {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        const tab = this.tabs.find((item) => item.id === tabId);
        for (const pane of tab?.panes ?? []) this.fitPane(pane.id);
      });
      // Do not steal the focus from a text field that opened meanwhile (e.g. renaming the tab
      // by double-click: the first click activates the tab, the second opens the name field).
      if (focusPaneId && !isEditingText()) this.runtimes.get(focusPaneId)?.terminal.focus();
    });
  }

  getTerminal(tabId: string, paneId: string): Terminal | null {
    const runtime = this.runtimes.get(paneId);
    return runtime && runtime.tabId === tabId ? runtime.terminal : null;
  }

  attachPane(tabId: string, paneId: string, element: HTMLElement): () => void {
    const terminal = this.getTerminal(tabId, paneId);
    const runtime = this.runtimes.get(paneId);
    if (!terminal || !runtime) return () => undefined;

    runtime.element = element;
    if (!runtime.opened) {
      terminal.open(element);
      runtime.opened = true;
    } else if (terminal.element && terminal.element.parentElement !== element) {
      // The pane moved to another tab (drag and drop, detach): move xterm's DOM along.
      element.appendChild(terminal.element);
      requestAnimationFrame(() => terminal.refresh(0, terminal.rows - 1));
    }

    runtime.observer?.disconnect();
    runtime.observer = new ResizeObserver(() => this.fitPane(paneId));
    runtime.observer.observe(element);
    if (this.activeTabId === tabId) {
      requestAnimationFrame(() => requestAnimationFrame(() => this.fitPane(paneId)));
    }

    // Clicking or tabbing into a pane makes it the active one (title, status, snippets, shortcuts).
    const onFocusIn = () => this.focusPane(paneId);
    element.addEventListener("focusin", onFocusIn);

    // Capture native paste events (WebView paste commands) before xterm's own
    // textarea handler sends them unchecked, so they share the multiline confirmation.
    const onNativePaste = (event: ClipboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      const text = event.clipboardData?.getData("text/plain") ?? "";
      if (text) this.pasteText(paneId, text);
    };
    element.addEventListener("paste", onNativePaste, true);

    // Mouse handling runs in the capture phase, before xterm forwards events to programs
    // that enabled mouse tracking (micro, htop, mc, ...).
    const onMouseDown = (event: MouseEvent) => {
      this.focusPane(paneId);
      if (event.button === 2) {
        // Right-click always belongs to the Crabshell menu, not to the program.
        event.stopPropagation();
        return;
      }
      if (event.button === 1 && HAS_PRIMARY_SELECTION) {
        // Middle click: Crabshell pastes the primary selection itself, exactly once. Neither the
        // program (micro would paste on its own) nor the WebView (pastes only where xterm's
        // hidden text field happens to be) gets the click; see also onMouseUp.
        event.preventDefault();
        event.stopPropagation();
        terminal.focus();
        void invoke<string>("read_primary_selection")
          .then((text) => this.pasteText(paneId, text))
          .catch((error: unknown) => this.updatePane(paneId, { notice: translateBackend(error) }));
        return;
      }
      if (
        event.button === 0 &&
        event.isTrusted &&
        !event.shiftKey &&
        this.clipboardPreferences.forceMouseSelection &&
        terminal.modes.mouseTrackingMode !== "none" &&
        event.target instanceof Element
      ) {
        // xterm selects instead of reporting the click when Shift is held, so replay the
        // click with Shift set.
        event.stopPropagation();
        event.preventDefault();
        event.target.dispatchEvent(new MouseEvent("mousedown", {
          bubbles: true,
          cancelable: true,
          composed: true,
          view: window,
          detail: event.detail,
          screenX: event.screenX,
          screenY: event.screenY,
          clientX: event.clientX,
          clientY: event.clientY,
          ctrlKey: event.ctrlKey,
          altKey: event.altKey,
          metaKey: event.metaKey,
          shiftKey: true,
          button: event.button,
          buttons: event.buttons,
        }));
      }
    };
    // The WebView pastes the primary selection on the release of the middle button, unless the
    // release is prevented; the program does not get it either.
    const onMouseUp = (event: MouseEvent) => {
      if (event.button !== 1 || !HAS_PRIMARY_SELECTION) return;
      event.preventDefault();
      event.stopPropagation();
    };
    const onContextMenu = (event: MouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
      const tab = this.tabs.find((item) => item.id === tabId);
      this.contextMenu = {
        tabId,
        paneId,
        split: (tab?.panes.length ?? 1) > 1,
        broadcast: tab?.broadcast ?? false,
        files: this.filesEnabled && this.paneState(paneId)?.kind === "ssh",
        cwd: this.paneState(paneId)?.cwd ?? "",
        x: event.clientX,
        y: event.clientY,
        hasSelection: terminal.hasSelection(),
        canPaste: this.canSendInput(paneId),
      };
      this.publish();
    };
    element.addEventListener("mousedown", onMouseDown, true);
    element.addEventListener("mouseup", onMouseUp, true);
    element.addEventListener("contextmenu", onContextMenu, true);

    return () => {
      element.removeEventListener("focusin", onFocusIn);
      element.removeEventListener("paste", onNativePaste, true);
      element.removeEventListener("mousedown", onMouseDown, true);
      element.removeEventListener("mouseup", onMouseUp, true);
      element.removeEventListener("contextmenu", onContextMenu, true);
      if (runtime.element !== element) return;
      runtime.observer?.disconnect();
      runtime.observer = null;
      runtime.element = null;
    };
  }

  // ---------------------------------------------------------------- sessions

  /** Starts (or restarts) the session of the tab's active pane. */
  async connect(tabId: string): Promise<void> {
    const paneId = this.activePaneOfTab(tabId);
    if (paneId) await this.connectPane(paneId);
  }

  /**
   * Starts (or restarts) a pane's session: SSH for server panes, the login shell for local panes.
   * `automatic` keeps counting the reconnect attempts; a start by the user begins anew.
   */
  async connectPane(paneId: string, automatic = false): Promise<void> {
    const pane = this.paneState(paneId);
    const runtime = this.runtimes.get(paneId);
    if (!pane || !runtime || runtime.closing || runtime.sessionId || pane.status === "connecting" || pane.status === "connected") return;
    const server = pane.kind === "ssh" ? pane.server : null;
    if (pane.kind === "ssh" && !server) return;
    this.clearReconnectTimer(runtime);
    if (!automatic) runtime.reconnectAttempts = 0;
    runtime.firstOutputAt = 0;
    // A new session reports its folder anew.
    runtime.cwdFromOsc7 = false;

    const sessionId = crypto.randomUUID();
    runtime.sessionId = sessionId;
    // Clipboard read permission and "don't ask again" for pastes only last for one session.
    runtime.clipboardReadAllowed = false;
    runtime.multilinePasteAllowed = false;
    if (this.pendingClipboardRead?.paneId === paneId) this.pendingClipboardRead = null;
    if (runtime.hadOutput) {
      // Reconnect: keep what was on screen. Only undo modes a program may have left behind when the
      // connection broke (micro's alternate screen, mouse reporting, hidden cursor, colors, ...).
      const alternate = runtime.terminal.buffer.active.type === "alternate";
      // The main screen keeps its cursor while a program uses the alternate one.
      const { cursorX, cursorY } = runtime.terminal.buffer.normal;
      const backToCursor = `\x1b[${cursorY + 1};${cursorX + 1}H`;
      // Then a fresh line below the old output.
      runtime.terminal.write((alternate ? LEAVE_ALTERNATE_SCREEN : "") + RECONNECT_MODE_RESET + backToCursor + "\r\n");
    } else {
      runtime.terminal.reset();
    }
    if (server) {
      const target = server.label ? `${server.label} (${serverAddress(server)})` : serverAddress(server);
      runtime.terminal.writeln(t("notice.connectingTo", { target }));
    }
    this.updatePane(paneId, { status: "connecting", notice: "", cwd: "", reconnectAt: 0, reconnectAttempt: automatic ? runtime.reconnectAttempts : 0 });
    this.applyAppearance(paneId);

    const onData = new Channel<ArrayBuffer>();
    onData.onmessage = (bytes) => {
      if (this.runtimes.get(paneId) !== runtime) return;
      if (!runtime.firstOutputAt) {
        runtime.firstOutputAt = Date.now();
        runtime.hadOutput = true;
        // ssh also prints its own errors; only a session still running a moment later has answered.
        window.setTimeout(() => {
          if (this.runtimes.get(paneId) === runtime && runtime.sessionId === sessionId && this.paneState(paneId)?.connectionLost) {
            this.updatePane(paneId, { connectionLost: false });
          }
        }, ANSWERED_MS);
      }
      runtime.terminal.write(new Uint8Array(bytes));
    };
    const onState = new Channel<SessionEvent>();
    onState.onmessage = (event) => {
      if (this.runtimes.get(paneId) !== runtime) return;
      if (runtime.closing && event.state === "connected") return;
      const status: SessionStatus = event.state;
      if (event.state === "disconnected" || event.state === "failed") {
        runtime.sessionId = null;
      }
      const lost = event.state === "disconnected" && pane.kind === "ssh" && !runtime.closing && event.exitCode === SSH_CONNECTION_ERROR;
      this.updatePane(paneId, {
        status,
        notice: "message" in event ? translateBackend(event.message) : "",
        ...(lost ? { connectionLost: true } : {}),
      });
      if (event.state === "connected") {
        requestAnimationFrame(() => requestAnimationFrame(() => this.fitPane(paneId)));
      }
      if (event.state === "disconnected") this.scheduleReconnect(paneId, runtime, event.exitCode);
    };

    const terminal = runtime.terminal;
    const size = {
      cols: terminal.cols >= 10 ? terminal.cols : 100,
      rows: terminal.rows >= 2 ? terminal.rows : 30,
    };
    const start = server
      ? invoke<void>("connect_host", {
        request: {
          sessionId,
          host: server.host,
          port: server.port,
          username: server.username || null,
          identityFile: server.identityFile || null,
          proxy: server.useProxy ? this.proxy : null,
          keepaliveSeconds: this.keepaliveSeconds,
          ...size,
        },
        onData,
        onState,
      })
      : invoke<void>("open_local_shell", { request: { sessionId, ...size }, onData, onState });
    const connectPromise = start.catch((error: unknown) => {
      if (runtime.sessionId === sessionId) runtime.sessionId = null;
      if (!runtime.closing && this.runtimes.get(paneId) === runtime) {
        this.updatePane(paneId, { status: "failed", notice: translateBackend(error) });
        runtime.terminal.writeln(`\r\n[Crabshell] ${translateBackend(error)}`);
      }
    });
    runtime.connectPromise = connectPromise;
    try {
      await connectPromise;
    } finally {
      if (runtime.connectPromise === connectPromise) runtime.connectPromise = null;
    }
  }

  /**
   * After an SSH session ended: reconnect automatically when the connection was lost (exit code
   * 255) after it had been established, or when an automatic attempt failed and attempts are left.
   * `exit`, a user disconnect and a server that never answered are left alone.
   */
  private scheduleReconnect(paneId: string, runtime: PaneRuntime, exitCode: number | null | undefined): void {
    const pane = this.paneState(paneId);
    const lost = pane?.kind === "ssh" && this.autoReconnect && !runtime.closing && exitCode === SSH_CONNECTION_ERROR;
    const established = runtime.firstOutputAt > 0 && Date.now() - runtime.firstOutputAt >= ESTABLISHED_MS;
    if (lost && established) runtime.reconnectAttempts = 0;
    if (!lost || (!established && (runtime.reconnectAttempts === 0 || runtime.reconnectAttempts >= MAX_RECONNECT_ATTEMPTS))) {
      runtime.reconnectAttempts = 0;
      return;
    }
    const delay = RECONNECT_DELAYS_MS[Math.min(runtime.reconnectAttempts, RECONNECT_DELAYS_MS.length - 1)];
    runtime.reconnectAttempts += 1;
    this.clearReconnectTimer(runtime);
    runtime.reconnectTimer = window.setTimeout(() => this.reconnectNow(paneId), delay);
    this.updatePane(paneId, { reconnectAt: Date.now() + delay, reconnectAttempt: runtime.reconnectAttempts });
  }

  /** Runs a pending automatic reconnect right away ("Now" button, back online). */
  reconnectNow(paneId: string): void {
    const runtime = this.runtimes.get(paneId);
    if (!runtime || runtime.reconnectTimer === null) return;
    this.clearReconnectTimer(runtime);
    this.updatePane(paneId, { reconnectAt: 0 });
    void this.connectPane(paneId, true);
  }

  /** Stops a pending automatic reconnect; the pane keeps its manual reconnect button. */
  cancelReconnect(paneId: string): void {
    const runtime = this.runtimes.get(paneId);
    if (!runtime || runtime.reconnectTimer === null) return;
    this.clearReconnectTimer(runtime);
    runtime.reconnectAttempts = 0;
    this.updatePane(paneId, { reconnectAt: 0, reconnectAttempt: 0 });
  }

  private clearReconnectTimer(runtime: PaneRuntime): void {
    if (runtime.reconnectTimer !== null) window.clearTimeout(runtime.reconnectTimer);
    runtime.reconnectTimer = null;
  }

  /** Ends the session of the tab's active pane. */
  async disconnect(tabId: string): Promise<void> {
    const paneId = this.activePaneOfTab(tabId);
    if (paneId) await this.disconnectPane(paneId);
  }

  async disconnectPane(paneId: string): Promise<void> {
    const runtime = this.runtimes.get(paneId);
    if (!runtime || !runtime.sessionId || runtime.closing) return;
    this.updatePane(paneId, { status: "disconnecting", notice: "" });
    if (runtime.connectPromise) await runtime.connectPromise;
    const sessionId = runtime.sessionId;
    if (!sessionId || this.runtimes.get(paneId) !== runtime) return;
    try {
      await invoke("close_session", { sessionId });
      if (runtime.sessionId === sessionId) runtime.sessionId = null;
      const pane = this.paneState(paneId);
      this.updatePane(paneId, { status: "disconnected", notice: pane?.kind === "local" ? t("notice.shellExited") : t("notice.disconnected") });
    } catch (error) {
      this.updatePane(paneId, { status: "failed", notice: translateBackend(error) });
    }
  }

  /** Ends the pane's session and frees its terminal; the pane stays in the tab list until the caller removes it. */
  private async shutdownPane(paneId: string): Promise<boolean> {
    const runtime = this.runtimes.get(paneId);
    if (!runtime || runtime.closing) return false;
    runtime.closing = true;
    this.updatePane(paneId, { status: "disconnecting", notice: "" });
    if (runtime.connectPromise) await runtime.connectPromise;
    if (this.runtimes.get(paneId) !== runtime) return false;

    const sessionId = runtime.sessionId;
    if (sessionId) {
      runtime.sessionId = null;
      try {
        await invoke("close_session", { sessionId });
      } catch {
        runtime.terminal.writeln(`\r\n[Crabshell] ${t("notice.closeFailed")}`);
      }
    }

    runtime.observer?.disconnect();
    if (runtime.selectionTimer !== null) window.clearTimeout(runtime.selectionTimer);
    this.clearReconnectTimer(runtime);
    runtime.terminal.dispose();
    this.runtimes.delete(paneId);
    if (this.pendingPaste?.paneId === paneId) this.pendingPaste = null;
    if (this.contextMenu?.paneId === paneId) this.contextMenu = null;
    if (this.pendingClipboardRead?.paneId === paneId) this.pendingClipboardRead = null;
    return true;
  }

  /** Closes one pane; closing the last pane closes the whole tab. */
  async closePane(paneId: string): Promise<void> {
    const tab = this.tabOf(paneId);
    if (!tab) return;
    if (tab.panes.length <= 1) {
      await this.closeTab(tab.id);
      return;
    }
    if (!(await this.shutdownPane(paneId))) return;
    this.tabs = this.tabs.map((item) => {
      if (item.id !== tab.id) return item;
      const panes = item.panes.filter((pane) => pane.id !== paneId);
      return withActivePane({ ...item, panes, split: panes.length > 1 ? item.split : null, activePaneId: item.activePaneId === paneId ? panes[0].id : item.activePaneId });
    });
    this.publish();
    const remaining = this.tabs.find((item) => item.id === tab.id);
    if (remaining && this.activeTabId === remaining.id) this.refitTab(remaining.id, remaining.activePaneId);
  }

  /** Closes the focused pane of the active tab (or the tab when it is not split). */
  closeActivePane(): void {
    const paneId = this.activePaneId();
    if (paneId) void this.closePane(paneId);
  }

  async closeTab(tabId: string): Promise<void> {
    const tab = this.tabs.find((item) => item.id === tabId);
    if (!tab) return;
    const results = await Promise.all(tab.panes.map((pane) => this.shutdownPane(pane.id)));
    if (!results.some(Boolean)) return;
    this.tabs = this.tabs.filter((item) => item.id !== tabId);
    if (this.activeTabId === tabId) {
      this.activeTabId = this.tabs.at(-1)?.id ?? null;
    }
    this.publish();
    if (this.activeTabId) this.activateTab(this.activeTabId);
  }

  /** Closes every tab right of the given one (tab menu). */
  async closeTabsRightOf(tabId: string): Promise<void> {
    const index = this.tabs.findIndex((item) => item.id === tabId);
    if (index < 0) return;
    await Promise.all(this.tabs.slice(index + 1).map((item) => this.closeTab(item.id)));
  }

  /** Closes all tabs (tab menu). */
  async closeAllTabs(): Promise<void> {
    await Promise.all(this.tabs.map((item) => this.closeTab(item.id)));
  }

  private fitPane(paneId: string): void {
    const runtime = this.runtimes.get(paneId);
    if (!runtime?.element || this.activeTabId !== runtime.tabId) return;
    try {
      runtime.fitAddon.fit();
      if (runtime.startOnFit && runtime.terminal.cols >= 10 && runtime.terminal.rows >= 2) {
        // The session starts with this size; no resize until the backend has opened it.
        runtime.startOnFit = false;
        void this.connectPane(paneId);
        return;
      }
      if (runtime.sessionId && runtime.terminal.cols >= 10 && runtime.terminal.rows >= 2) {
        void invoke("resize_session", {
          sessionId: runtime.sessionId,
          cols: runtime.terminal.cols,
          rows: runtime.terminal.rows,
        }).catch((error: unknown) => this.updatePane(paneId, { notice: translateBackend(error) }));
      }
    } catch {
      return;
    }
  }

  /** Applies the user's shortcut settings (missing actions use the defaults). */
  setKeybindings(custom: Keybindings | undefined): void {
    this.bindings = resolveKeybindings(custom);
    this.keyMap = new Map();
    for (const { action } of KEY_ACTIONS) {
      for (const combo of this.bindings[action]) if (!this.keyMap.has(combo)) this.keyMap.set(combo, action);
    }
  }

  /** Display label of an action's first shortcut, e.g. "Ctrl+Shift+E", or "" when unbound. */
  shortcutLabel(action: KeyAction): string {
    return primaryCombo(this.bindings, action);
  }

  private handleTerminalKey(event: KeyboardEvent, paneId: string): boolean {
    if (event.type !== "keydown") return true;
    const combo = comboFromEvent(event);
    const action = combo ? this.keyMap.get(combo) : undefined;
    if (!action || !this.runAction(action, paneId)) return true;
    // preventDefault also suppresses the native paste event, so text is not inserted twice.
    event.preventDefault();
    return false;
  }

  /**
   * Shortcuts while the focus is outside a terminal (e.g. on the welcome guide or a button).
   * Copy and paste are left to the WebView there. Returns true when the key was handled.
   */
  handleGlobalKey(event: KeyboardEvent): boolean {
    const combo = comboFromEvent(event);
    const action = combo ? this.keyMap.get(combo) : undefined;
    if (!action || action === "copy" || action === "paste") return false;
    if (!this.runAction(action, this.activePaneId())) return false;
    event.preventDefault();
    return true;
  }

  /** Runs a shortcut action for a pane (or for the app when no pane is open). False when it did nothing. */
  private runAction(action: KeyAction, paneId: string | null): boolean {
    switch (action) {
      case "copy":
        if (!paneId) return false;
        void this.copySelection(paneId);
        return true;
      case "paste":
        if (!paneId) return false;
        void this.pasteFromClipboard(paneId);
        return true;
      case "snippets":
        this.snippetShortcutHandler?.();
        return true;
      case "toggleSidebar":
        this.sidebarShortcutHandler?.();
        return true;
      case "newTab":
        this.newTabShortcutHandler?.();
        return true;
      case "localShell":
        this.openLocalShell();
        return true;
      case "close":
        if (!paneId) return false;
        void this.closePane(paneId);
        return true;
      case "splitRight":
      case "splitDown":
        if (!paneId) return false;
        this.focusPane(paneId);
        this.splitActiveTab(action === "splitRight" ? "row" : "column", { kind: "same" });
        return true;
      case "broadcast": {
        const tab = paneId ? this.tabOf(paneId) : undefined;
        // Not split: let the program have the keys.
        if (!tab || tab.panes.length < 2) return false;
        this.toggleBroadcast(tab.id);
        return true;
      }
      case "otherPane": {
        const other = paneId ? this.tabOf(paneId)?.panes.find((pane) => pane.id !== paneId) : undefined;
        // Not split: let the program have the keys.
        if (!other) return false;
        this.focusPane(other.id, true);
        return true;
      }
      case "zoomIn":
      case "zoomOut":
      case "zoomReset": {
        const tabId = paneId ? this.runtimes.get(paneId)?.tabId : this.activeTabId;
        if (!tabId) return false;
        this.zoomTab(tabId, action === "zoomIn" ? 1 : action === "zoomOut" ? -1 : 0);
        return true;
      }
      case "nextTab":
      case "previousTab": {
        const activeTabId = this.activeTabId;
        if (this.tabs.length > 1 && activeTabId) {
          const index = this.tabs.findIndex((tab) => tab.id === activeTabId);
          const step = action === "previousTab" ? -1 : 1;
          this.activateTab(this.tabs[(index + step + this.tabs.length) % this.tabs.length].id);
        }
        return true;
      }
    }
  }

  private updatePane(paneId: string, patch: Partial<TerminalPaneState>): void {
    this.tabs = this.tabs.map((tab) => tab.panes.some((pane) => pane.id === paneId)
      ? withActivePane({ ...tab, panes: tab.panes.map((pane) => pane.id === paneId ? { ...pane, ...patch } : pane) })
      : tab);
    this.publish();
  }

  private publish(): void {
    this.snapshot = {
      tabs: this.tabs,
      activeTabId: this.activeTabId,
      pendingPaste: this.pendingPaste,
      contextMenu: this.contextMenu,
      pendingClipboardRead: this.pendingClipboardRead ? { tabId: this.pendingClipboardRead.tabId, paneId: this.pendingClipboardRead.paneId } : null,
    };
    for (const listener of this.listeners) listener();
  }

  private serverTitle(server: SavedHost): string {
    return server.label || (server.username ? `${server.username}@${server.host}` : server.host);
  }
}

export const terminalStore = new TerminalStore();
