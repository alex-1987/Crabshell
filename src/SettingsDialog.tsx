import { open } from "@tauri-apps/plugin-dialog";
import { useState } from "react";
import ColorField from "./ColorField";
import DesktopIntegration from "./DesktopIntegration";
import FontSettings from "./FontSettings";
import UpdateCheckButton from "./UpdateCheckButton";
import { DEFAULT_TERMINAL_FONT, fontStack } from "./fonts";
import ShortcutList from "./ShortcutList";
import { DEFAULT_APPEARANCE_ID, MAX_FONT_SIZE, MIN_FONT_SIZE, pathColorOf, promptColorOf } from "./appearance";
import { designTabColorOf } from "./labels";
import type { AppSettings, Appearance, ClickMode, ClipboardReadMode, ProxyType, SavedHost, ThemeMode, WindowFrame } from "./terminalTypes";
import { activeProxy } from "./proxy";
import { languageFromLocale, translateBackend, languageNames, languages, t, type LanguageSetting, type MessageKey } from "./i18n";
import { themeModeCycle, themeModeLabel, UI_SCALE_MAX, UI_SCALE_MIN } from "./uiTheme";

type SettingsDialogProps = {
  settings: AppSettings;
  servers: SavedHost[];
  initialAppearanceId?: string;
  systemLocale: string | null;
  onSave: (settings: AppSettings) => Promise<void>;
  onClose: () => void;
};

type Section = "display" | "terminal" | "behavior" | "prompts" | "shortcuts" | "proxy" | "system" | "appearances";

/** Left navigation of the settings dialog, in this order. */
const sections: { id: Section; label: MessageKey }[] = [
  { id: "display", label: "settings.display" },
  { id: "terminal", label: "settings.terminal" }, 
  { id: "behavior", label: "settings.behavior" },
  { id: "prompts", label: "settings.prompts" },
  { id: "shortcuts", label: "settings.shortcuts" },
  { id: "proxy", label: "settings.proxy" },
  { id: "system", label: "settings.system" },
  { id: "appearances", label: "settings.designs" },
];

const colorFields: { key: keyof Pick<Appearance, "foreground" | "background" | "cursor" | "selection">; label: MessageKey }[] = [
  { key: "foreground", label: "settings.foreground" },
  { key: "background", label: "settings.background" },
  { key: "cursor", label: "settings.cursor" },
  { key: "selection", label: "settings.selection" },
];

export default function SettingsDialog({ settings, servers, initialAppearanceId, systemLocale, onSave, onClose }: SettingsDialogProps) {
  const [draft, setDraft] = useState<AppSettings>(settings);
  const [section, setSection] = useState<Section>(initialAppearanceId ? "appearances" : "display");
  const [selectedId, setSelectedId] = useState(initialAppearanceId ?? settings.defaultAppearanceId);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const selected = draft.appearances.find((item) => item.id === selectedId) ?? draft.appearances[0];
  const promptColor = promptColorOf(selected);
  const pathColor = pathColorOf(selected);
  const nameInvalid = draft.appearances.some((item) => !item.name.trim());

  function updateAppearance(patch: Partial<Appearance>) {
    setDraft((current) => ({
      ...current,
      appearances: current.appearances.map((item) => (item.id === selected.id ? { ...item, ...patch } : item)),
    }));
  }

  function addAppearance(base: Appearance, name: string) {
    const appearance: Appearance = { ...base, id: crypto.randomUUID(), name };
    setDraft((current) => ({ ...current, appearances: [...current.appearances, appearance] }));
    setSelectedId(appearance.id);
  }

  function removeAppearance() {
    if (selected.id === DEFAULT_APPEARANCE_ID) return;
    const remaining = draft.appearances.filter((item) => item.id !== selected.id);
    setDraft((current) => ({
      ...current,
      appearances: remaining,
      defaultAppearanceId: current.defaultAppearanceId === selected.id ? DEFAULT_APPEARANCE_ID : current.defaultAppearanceId,
      localAppearanceId: current.localAppearanceId === selected.id ? "" : current.localAppearanceId,
    }));
    setSelectedId(DEFAULT_APPEARANCE_ID);
  }

  async function save() {
    if (nameInvalid) {
      setError(t("settings.nameRequired"));
      return;
    }
    setSaving(true);
    try {
      await onSave({
        ...draft,
        appearances: draft.appearances.map((item) => ({ ...item, name: item.name.trim() })),
      });
    } catch (saveError) {
      setError(t("notice.saveSettingsFailed", { error: translateBackend(saveError) }));
      setSaving(false);
    }
  }

  const usedBy = servers
    .filter((server) => server.appearanceId ? server.appearanceId === selected.id : selected.id === draft.defaultAppearanceId)
    .map((server) => server.label || server.host);
  if ((draft.localAppearanceId || draft.defaultAppearanceId) === selected.id) usedBy.unshift(t("settings.localShells"));

  return (
    <div className="dialog-scrim" onKeyDown={(event) => { if (event.key === "Escape") onClose(); }} onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }} role="presentation">
      <section aria-labelledby="settings-title" aria-modal="true" className="server-dialog settings-dialog" role="dialog">
        {/* Title and Save/Cancel stay put; only the section content scrolls. */}
        <div className="settings-top">
          <header className="dialog-heading settings-heading">
            <h2 id="settings-title">{t("settings.title")}</h2>
            <div className="settings-top-actions">
              <button className="button button-secondary" onClick={onClose} type="button">{t("common.cancel")}</button>
              <button className="button button-primary" disabled={saving} onClick={() => void save()} type="button">{t("common.save")}</button>
              <button aria-label={t("settings.close")} className="icon-button" onClick={onClose} type="button">×</button>
            </div>
          </header>

          {error && <div aria-live="polite" className="editor-notice settings-error">{error}</div>}
        </div>

        <div className="settings-body">
          <nav aria-label={t("settings.sections")} className="settings-nav" role="tablist" aria-orientation="vertical">
            {sections.map((item) => (
              <button aria-selected={section === item.id} autoFocus={section === item.id} className="settings-nav-item" key={item.id} onClick={() => setSection(item.id)} role="tab" type="button">{t(item.label)}</button>
            ))}
          </nav>

          <div className="settings-content">
            {section === "display" && (
              <div className="settings-panel" role="tabpanel">
                <label className="field-label" htmlFor="language">{t("settings.language")}</label>
                <select id="language" onChange={(event) => setDraft({ ...draft, language: event.target.value as LanguageSetting })} value={draft.language}>
                  <option value="system">{t("settings.languageSystem", { name: languageNames[languageFromLocale(systemLocale) ?? languageFromLocale(navigator.language) ?? "en"] })}</option>
                  {languages.map((language) => <option key={language} value={language}>{languageNames[language]}</option>)}
                </select>
                <label className="field-label" htmlFor="theme-mode">{t("settings.colorScheme")}</label>
                <select id="theme-mode" onChange={(event) => setDraft({ ...draft, themeMode: event.target.value as ThemeMode })} value={draft.themeMode}>
                  {themeModeCycle.map((mode) => <option key={mode} value={mode}>{themeModeLabel(mode)}</option>)}
                </select>
                <label className="field-label" htmlFor="window-frame">{t("settings.windowFrame")}</label>
                <select id="window-frame" onChange={(event) => setDraft({ ...draft, windowFrame: event.target.value as WindowFrame })} value={draft.windowFrame}>
                  <option value="crabshell">{t("settings.windowFrameCrabshell")}</option>
                  <option value="system">{t("settings.windowFrameSystem")}</option>
                </select>
                <div className="form-footnote">{t("settings.windowFrameHint")}</div>
                <label className="field-label" htmlFor="ui-scale">{t("settings.uiScale")} <span>{draft.uiScale} %</span></label>
                <div className="range-row">
                  <input className="range-input" id="ui-scale" max={UI_SCALE_MAX} min={UI_SCALE_MIN} onChange={(event) => setDraft({ ...draft, uiScale: Number(event.target.value) })} step={5} type="range" value={draft.uiScale} />
                  <button className="text-action" disabled={draft.uiScale === 100} onClick={() => setDraft({ ...draft, uiScale: 100 })} type="button">{t("settings.reset")}</button>
                </div>
                <div className="form-footnote">{t("settings.uiScaleHint")}</div>
                <FontSettings onChange={(uiFont) => setDraft({ ...draft, uiFont })} part="ui" value={draft.uiFont} />
              </div>
            )}

            {section === "terminal" && (
              <div className="settings-panel" role="tabpanel">
                <FontSettings onChange={(terminalFont) => setDraft({ ...draft, terminalFont })} part="terminal" value={draft.terminalFont} />
                <h3>{t("settings.clipboard")}</h3>
                <label className="sidebar-setting">
                  <input checked={draft.copyOnSelect} onChange={(event) => setDraft({ ...draft, copyOnSelect: event.target.checked })} type="checkbox" />
                  <span>{t("settings.copyOnSelect")}</span>
                </label>
                <label className="sidebar-setting">
                  <input checked={draft.allowClipboardWrite} onChange={(event) => setDraft({ ...draft, allowClipboardWrite: event.target.checked })} type="checkbox" />
                  <span>{t("settings.allowClipboardWrite")}</span>
                </label>
                <div className="form-footnote">{t("settings.allowClipboardWriteHint")}</div>
                <label className="sidebar-setting">
                  <input checked={draft.forceMouseSelection} onChange={(event) => setDraft({ ...draft, forceMouseSelection: event.target.checked })} type="checkbox" />
                  <span>{t("settings.forceMouseSelection")}</span>
                </label>
                <div className="form-footnote">{t("settings.forceMouseSelectionHint")}</div>
              </div>
            )}

            {section === "appearances" && (
              <>
                <div className="settings-panel settings-design-defaults">
                  <div>
                    <label className="field-label" htmlFor="default-appearance">{t("settings.defaultDesign")}</label>
                    <select id="default-appearance" onChange={(event) => setDraft({ ...draft, defaultAppearanceId: event.target.value })} value={draft.defaultAppearanceId}>
                      {draft.appearances.map((item) => <option key={item.id} value={item.id}>{item.name || t("settings.unnamed")}</option>)}
                    </select>
                  </div>
                  <div>
                    <label className="field-label" htmlFor="local-appearance">{t("settings.localDesign")}</label>
                    <select id="local-appearance" onChange={(event) => setDraft({ ...draft, localAppearanceId: event.target.value })} value={draft.localAppearanceId}>
                      <option value="">{t("settings.defaultDesignOption")}</option>
                      {draft.appearances.map((item) => <option key={item.id} value={item.id}>{item.name || t("settings.unnamed")}</option>)}
                    </select>
                  </div>
                </div>
              <div className="settings-panel appearance-layout" role="tabpanel">
                <div className="appearance-list">
                  {draft.appearances.map((item) => (
                    <button aria-pressed={item.id === selected.id} className="appearance-item" key={item.id} onClick={() => setSelectedId(item.id)} type="button">
                      <span className="appearance-swatch" style={{ background: item.background, color: item.foreground, borderColor: designTabColorOf(item) }}>A</span>
                      <span className="appearance-item-name">{item.name || t("settings.unnamed")}</span>
                      {item.id === draft.defaultAppearanceId && <span className="appearance-badge">{t("settings.defaultBadge")}</span>}
                    </button>
                  ))}
                  <button className="button button-secondary" onClick={() => addAppearance(selected, t("settings.copySuffix", { name: selected.name }))} type="button">{t("settings.duplicate")}</button>
                  <button className="button button-secondary" onClick={() => addAppearance(draft.appearances[0], t("settings.newDesign"))} type="button">{t("settings.addDesign")}</button>
                </div>

                <div className="appearance-editor">
                  <label className="field-label" htmlFor="appearance-name">{t("settings.name")}</label>
                  <input autoComplete="off" id="appearance-name" maxLength={64} onChange={(event) => updateAppearance({ name: event.target.value })} value={selected.name} />

                  <div className="color-grid">
                    {colorFields.map((field) => (
                      <ColorField key={field.key} label={t(field.label)} onChange={(value) => updateAppearance({ [field.key]: value })} value={selected[field.key]} />
                    ))}
                    <ColorField
                      label={t("settings.tabColor")}
                      none={{ active: Boolean(selected.hideTabColor), label: t("settings.hideTabColor"), onSelect: () => updateAppearance({ hideTabColor: true }) }}
                      onChange={(value) => updateAppearance({ tabColor: value, hideTabColor: false })}
                      value={selected.tabColor}
                    />
                    <div className="prompt-color-field">
                      <ColorField label={t("settings.promptColor")} onChange={(value) => updateAppearance({ promptColor: value })} value={promptColor} />
                      <div className="form-footnote">{t("settings.promptColorHint")}</div>
                      <button className="button button-secondary prompt-color-reset" disabled={!selected.promptColor} onClick={() => updateAppearance({ promptColor: "" })} title={t("settings.promptColorAutomatic")} type="button">{t("settings.reset")}</button>
                    </div>
                  </div>

                  <label className="field-label" htmlFor="appearance-font-size">{t("settings.fontSize")} <span>{selected.fontSize} px</span></label>
                  <input className="range-input" id="appearance-font-size" max={MAX_FONT_SIZE} min={MIN_FONT_SIZE} onChange={(event) => updateAppearance({ fontSize: Number(event.target.value) })} type="range" value={selected.fontSize} />

                  <div className="appearance-preview" style={{ background: selected.background, color: selected.foreground, fontFamily: fontStack(draft.terminalFont, DEFAULT_TERMINAL_FONT), fontSize: `${selected.fontSize}px`, borderTopColor: designTabColorOf(selected) }}>
                    <div><span style={{ color: promptColor }}>admin@server</span>:<span style={{ color: pathColor }}>~</span>$ ls -la</div>
                    <div><span style={{ background: `${selected.selection}88` }}>{t("settings.previewSelected")}</span> {t("settings.previewNormal")}</div>
                    <div><span style={{ color: promptColor }}>admin@server</span>:<span style={{ color: pathColor }}>~</span>$ <span className="appearance-preview-cursor" style={{ background: selected.cursor }} /></div>
                  </div>

                  <div className="form-footnote">
                    {usedBy.length === 0 ? t("settings.unused") : t("settings.usedBy", { names: usedBy.join(", ") })}
                    {" "}{t("settings.assignHint")}
                  </div>
                  <div className="appearance-actions">
                    {selected.id === draft.defaultAppearanceId ? (
                      <span className="appearance-default-note">✓ {t("settings.isDefaultDesign")}</span>
                    ) : (
                      <button className="button button-secondary" onClick={() => setDraft({ ...draft, defaultAppearanceId: selected.id })} type="button">{t("settings.makeDefaultDesign")}</button>
                    )}
                    {selected.id !== DEFAULT_APPEARANCE_ID && (
                      <button className="text-action text-danger" onClick={removeAppearance} type="button">{t("settings.deleteDesign")}</button>
                    )}
                  </div>
                </div>
              </div>
              </>
            )}

            {section === "behavior" && (
              <div className="settings-panel" role="tabpanel">
                <label className="field-label" htmlFor="server-open-click">{t("settings.serverOpenClick")}</label>
                <select id="server-open-click" onChange={(event) => setDraft({ ...draft, serverOpenClick: event.target.value as ClickMode })} value={draft.serverOpenClick}>
                  <option value="single">{t("settings.clickSingle")}</option>
                  <option value="double">{t("settings.clickDouble")}</option>
                </select>
                <label className="field-label" htmlFor="snippet-insert-click">{t("settings.snippetInsertClick")}</label>
                <select id="snippet-insert-click" onChange={(event) => setDraft({ ...draft, snippetInsertClick: event.target.value as ClickMode })} value={draft.snippetInsertClick}>
                  <option value="single">{t("settings.clickSingle")}</option>
                  <option value="double">{t("settings.clickDouble")}</option>
                </select>
                <label className="field-label" htmlFor="restore-tabs">{t("settings.startup")}</label>
                <select id="restore-tabs" onChange={(event) => setDraft({ ...draft, restoreTabs: event.target.value === "restore" })} value={draft.restoreTabs ? "restore" : "empty"}>
                  <option value="empty">{t("settings.startupEmpty")}</option>
                  <option value="restore">{t("settings.startupRestore")}</option>
                </select>
                <div className="form-footnote">{t("settings.startupHint")}</div>
                <label className="sidebar-setting">
                  <input checked={draft.autoReconnect} onChange={(event) => setDraft({ ...draft, autoReconnect: event.target.checked })} type="checkbox" />
                  <span>{t("settings.autoReconnect")}</span>
                </label>
                <div className="form-footnote">{t("settings.autoReconnectHint")}</div>
                <div className="keepalive-row">
                  <label className="sidebar-setting">
                    <input checked={draft.keepaliveEnabled} onChange={(event) => setDraft({ ...draft, keepaliveEnabled: event.target.checked })} type="checkbox" />
                    <span>{t("settings.keepalive")}</span>
                  </label>
                  <input
                    aria-label={t("settings.keepaliveSeconds")}
                    className="port-input"
                    disabled={!draft.keepaliveEnabled}
                    inputMode="numeric"
                    onBlur={() => setDraft({ ...draft, keepaliveSeconds: Math.min(300, Math.max(5, draft.keepaliveSeconds || 10)) })}
                    onChange={(event) => setDraft({ ...draft, keepaliveSeconds: Number(event.target.value.replace(/\D/g, "").slice(0, 3)) || 0 })}
                    title={t("settings.keepaliveSeconds")}
                    type="text"
                    value={draft.keepaliveSeconds || ""}
                  />
                  <span>{t("settings.seconds")}</span>
                </div>
                <div className="form-footnote">{t("settings.keepaliveHint", { seconds: (draft.keepaliveSeconds || 10) * 3 })}</div>
                <label className="sidebar-setting">
                  <input checked={draft.filesEnabled} onChange={(event) => setDraft({ ...draft, filesEnabled: event.target.checked })} type="checkbox" />
                  <span>{t("settings.filesEnabled")}</span>
                </label>
                <div className="form-footnote">{t("settings.filesEnabledHint")}</div>
              </div>
            )}

            {section === "prompts" && (
              <div className="settings-panel" role="tabpanel">
                <label className="sidebar-setting">
                  <input checked={draft.confirmClose} onChange={(event) => setDraft({ ...draft, confirmClose: event.target.checked })} type="checkbox" />
                  <span>{t("settings.confirmClose")}</span>
                </label>
                <div className="form-footnote">{t("settings.confirmCloseHint")}</div>
                <label className="sidebar-setting">
                  <input checked={draft.confirmMultilinePaste} onChange={(event) => setDraft({ ...draft, confirmMultilinePaste: event.target.checked })} type="checkbox" />
                  <span>{t("settings.confirmPaste")}</span>
                </label>
                <label className="field-label" htmlFor="clipboard-read">{t("settings.clipboardRead")}</label>
                <select id="clipboard-read" onChange={(event) => setDraft({ ...draft, clipboardRead: event.target.value as ClipboardReadMode })} value={draft.clipboardRead}>
                  <option value="ask">{t("settings.clipboardReadAsk")}</option>
                  <option value="always">{t("settings.clipboardReadAlways")}</option>
                  <option value="never">{t("settings.clipboardReadNever")}</option>
                </select>
                <div className="form-footnote">{t("settings.clipboardReadHint")}</div>
              </div>
            )}

            {section === "shortcuts" && <ShortcutList keybindings={draft.keybindings} onChange={(keybindings) => setDraft({ ...draft, keybindings })} />}

            {section === "proxy" && (
              <div className="settings-panel" role="tabpanel">
                <div className="form-footnote">{t("settings.proxyIntro")}</div>
                <label className="sidebar-setting">
                  <input checked={draft.proxyEnabled} onChange={(event) => setDraft({ ...draft, proxyEnabled: event.target.checked })} type="checkbox" />
                  <span>{t("settings.proxyEnabled")}</span>
                </label>
                <label className="field-label" htmlFor="proxy-type">{t("settings.proxyType")}</label>
                <select id="proxy-type" onChange={(event) => setDraft({ ...draft, proxyType: event.target.value as ProxyType })} value={draft.proxyType}>
                  <option value="socks5">SOCKS5</option>
                  <option value="http">HTTP (CONNECT)</option>
                </select>
                <label className="field-label" htmlFor="proxy-host">{t("settings.proxyHost")}</label>
                <div className="host-port-row">
                  <input autoComplete="off" id="proxy-host" onChange={(event) => setDraft({ ...draft, proxyHost: event.target.value.trim() })} placeholder="proxy.example.com" spellCheck={false} value={draft.proxyHost} />
                  <input aria-label={t("settings.proxyPort")} autoComplete="off" className="port-input" inputMode="numeric" onChange={(event) => setDraft({ ...draft, proxyPort: Number(event.target.value.replace(/\D/g, "").slice(0, 5)) || 0 })} placeholder={draft.proxyType === "http" ? "8080" : "1080"} title={t("settings.proxyPort")} type="text" value={draft.proxyPort || ""} />
                </div>
                <div aria-live="polite" className="form-footnote">
                  {activeProxy(draft)
                    ? t("settings.proxyActive", { count: servers.filter((server) => server.useProxy).length })
                    : draft.proxyEnabled ? t("settings.proxyIncomplete") : t("settings.proxyOff")}
                </div>
                <div className="form-footnote">{t("settings.proxyNotes")}</div>
              </div>
            )}

            {section === "system" && (
              <div className="settings-panel" role="tabpanel">
                <h3>{t("settings.updates")}</h3>
                <label className="sidebar-setting">
                  <input checked={draft.checkUpdates} onChange={(event) => setDraft({ ...draft, checkUpdates: event.target.checked, updatesAsked: true })} type="checkbox" />
                  <span>{t("settings.checkUpdates")}</span>
                </label>
                <div className="form-footnote">{t("settings.checkUpdatesHint")}</div>
                <UpdateCheckButton />
                <h3>{t("settings.editor")}</h3>
                <div className="key-picker">
                  <span className="key-picker-name" title={draft.editor || undefined}>{draft.editor || t("settings.editorDefault")}</span>
                  <button
                    className="button button-secondary key-picker-button"
                    onClick={() => {
                      void open({ multiple: false, directory: false, title: t("settings.editorPick") }).then((picked) => {
                        if (typeof picked === "string") setDraft({ ...draft, editor: picked });
                      }).catch(() => undefined);
                    }}
                    type="button"
                  >
                    {t("settings.editorPick")}
                  </button>
                  {draft.editor && <button aria-label={t("settings.editorReset")} className="button button-secondary key-picker-clear" onClick={() => setDraft({ ...draft, editor: "" })} title={t("settings.editorReset")} type="button">×</button>}
                </div>
                <div className="form-footnote">{t("settings.editorHint")}</div>
                <DesktopIntegration />
              </div>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}
