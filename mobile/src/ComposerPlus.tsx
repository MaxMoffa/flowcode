import { useEffect, useRef, useState } from "react";
import type { ChatConnector } from "../../shared/remote-types";
import { AdaptiveSheet } from "./AdaptiveSheet";
import { useBackHandler, useEscape } from "./back";
import { ChatConnectors } from "./ChatConnectors";
import { allowPhotos, loadRecentPhotos, readPhoto, type RecentPhoto } from "./composerPhotos";
import { t } from "./i18n";
import { CloseIcon, Svg } from "./icons";
import { showToast } from "./remote";
import "./composer-plus.css";

interface ComposerPlusProps {
  open: boolean;
  onClose: () => void;
  /** Files picked (or a recent photo): they go the attachment path. */
  onFiles: (files: File[]) => void;
  /** The "In this chat" section: only with the host's cap "chatConnectors" and its data. */
  connectors?: ChatConnector[];
  onConnectorToggle?: (id: string, on: boolean) => void;
  onReopen?: () => void;
}

const FileGlyph = () => (
  <Svg size={22}>
    <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
    <path d="M14 3v5h5" />
  </Svg>
);

const CameraGlyph = () => (
  <Svg size={22}>
    <path d="M4 8h3l1.5-2h7L17 8h3v11H4z" />
    <circle cx="12" cy="13.5" r="3.5" />
  </Svg>
);

const ImagesGlyph = () => (
  <Svg size={26}>
    <rect x="3" y="5" width="18" height="14" rx="2" />
    <circle cx="9" cy="10" r="1.6" />
    <path d="m21 16-5-5-8 8" />
  </Svg>
);

type Recent = { state: "loading" } | { state: "none" } | { state: "denied" } | { state: "ready"; items: RecentPhoto[] };

/**
 * The composer's "+": a bottom drawer "Aggiungi al messaggio" with the recent photos, the file and camera
 * buttons and, when the desktop serves them, the chat's connectors. Recent photos need the Android plugin;
 * elsewhere that strip is simply not shown.
 */
export function ComposerPlus({ open, onClose, onFiles, connectors, onConnectorToggle, onReopen }: ComposerPlusProps) {
  const fileInput = useRef<HTMLInputElement>(null);
  const photoInput = useRef<HTMLInputElement>(null);
  const cameraInput = useRef<HTMLInputElement>(null);
  const [recent, setRecent] = useState<Recent>({ state: "loading" });
  const [taking, setTaking] = useState<string | null>(null);
  const [changed, setChanged] = useState(false);
  useEscape(open, onClose);
  useBackHandler(open, onClose);

  const load = async () => {
    const r = await loadRecentPhotos();
    if (!r) setRecent({ state: "none" });
    else if (!r.granted) setRecent({ state: "denied" });
    else setRecent(r.items.length === 0 ? { state: "none" } : { state: "ready", items: r.items });
  };

  useEffect(() => {
    if (!open) return;
    setRecent({ state: "loading" });
    setChanged(false);
    void load();
  }, [open]);

  const picked = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = "";
    if (files.length === 0) return;
    onFiles(files);
    onClose();
  };

  const take = async (p: RecentPhoto) => {
    if (taking) return;
    setTaking(p.id);
    try {
      onFiles([await readPhoto(p.id)]);
      onClose();
    } catch {
      showToast(t("plusPhotoFail"));
    }
    setTaking(null);
  };

  const allow = async () => {
    await allowPhotos();
    setRecent({ state: "loading" });
    await load();
  };

  const showConns = !!connectors && connectors.length > 0 && !!onConnectorToggle;

  return (
    <>
      <input ref={fileInput} type="file" multiple hidden onChange={picked} />
      <input ref={photoInput} type="file" accept="image/*" multiple hidden onChange={picked} />
      <input ref={cameraInput} type="file" accept="image/*" capture="environment" hidden onChange={picked} />
      <AdaptiveSheet open={open} onClose={onClose} variant="drawer" side="right" portal panelClass="plus-sheet" label={t("plusTitle")}>
        <div className="tm-grabber" />
        <header className="tm-sheet-head">
          <h2>{t("plusTitle")}</h2>
          <button type="button" className="tm-btn" aria-label={t("closeViewer")} onClick={onClose}>
            <CloseIcon />
          </button>
        </header>
        <div className="plus-body">
          {recent.state === "denied" && (
            <div className="plus-ask">
              <b>{t("plusPhotosAsk")}</b>
              <small>{t("plusPhotosAskNote")}</small>
              <button type="button" className="plus-allow" onClick={allow}>
                {t("plusPhotosAllow")}
              </button>
            </div>
          )}
          {recent.state !== "denied" && (
            <section>
              <h3 className="plus-h">{t("plusRecent")}</h3>
              {recent.state === "loading" && (
                <div className="plus-strip" aria-hidden="true">
                  {[0, 1, 2, 3].map((i) => (
                    <span key={i} className="plus-thumb is-ghost" />
                  ))}
                </div>
              )}
              {recent.state === "none" && <p className="plus-empty">{t("plusNoPhotos")}</p>}
              {recent.state === "ready" && (
                <div className="plus-strip">
                  {recent.items.map((p) => (
                    <button key={p.id} type="button" className={"plus-thumb" + (taking === p.id ? " is-taking" : "")} onClick={() => take(p)}>
                      <img src={`data:image/jpeg;base64,${p.thumb}`} alt="" draggable={false} />
                    </button>
                  ))}
                  <button type="button" className="plus-thumb is-all" onClick={() => photoInput.current?.click()}>
                    <ImagesGlyph />
                    <span>{t("plusAllPhotos")}</span>
                  </button>
                </div>
              )}
            </section>
          )}
          <div className="plus-big">
            <button type="button" onClick={() => fileInput.current?.click()}>
              <FileGlyph />
              <b>{t("plusFile")}</b>
              <small>{t("plusFileNote")}</small>
            </button>
            <button type="button" onClick={() => cameraInput.current?.click()}>
              <CameraGlyph />
              <b>{t("plusCamera")}</b>
              <small>{t("plusCameraNote")}</small>
            </button>
          </div>
          {showConns && (
            <ChatConnectors
              connectors={connectors!}
              onToggle={(id, on) => {
                setChanged(true);
                onConnectorToggle!(id, on);
              }}
              onReopen={onReopen}
              changed={changed}
            />
          )}
        </div>
      </AdaptiveSheet>
    </>
  );
}
