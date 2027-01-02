import { useRef, useState, type ReactNode } from "react";
import { useI18n } from "../i18n";
import { useOutsideClose } from "../hooks/useOutsideClose";

/** The "+" segment of the composer's pill and the small menu it opens upward. */
export default function ChatAttachMenu({
  disabled,
  onPickFile,
  onPasteImage,
  extraItems,
  warning,
}: {
  disabled: boolean;
  onPickFile: () => void;
  onPasteImage: () => void;
  /** Extension point: rows drawn under a separator after the built-in ones (the connectors submenu). */
  extraItems?: (close: () => void) => ReactNode;
  /** Something in the menu needs a look: a dot on the button, and this text in its label. */
  warning?: string;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLDivElement>(null);
  // A dialog opened from a row (the connectors "add" dialog, in a portal) is part of the menu: pressing in it must not unmount it.
  // Escape is left to that dialog while it is open: it closes itself, the menu (and its "saved" banner) stays.
  useOutsideClose(open, [anchorRef], () => { if (!document.querySelector(".modal-backdrop")) setOpen(false); }, { escape: true, ignore: (el) => !!el.closest(".modal-backdrop") });
  const close = () => setOpen(false);
  const pick = (action: () => void) => () => {
    close();
    action();
  };
  const label = warning ? `${t("chat.attach")} · ${warning}` : t("chat.attach");
  return (
    <div className="chat-mode-anchor" ref={anchorRef}>
      <button
        type="button"
        className="chat-mode-pill chat-attach-pill"
        aria-haspopup="menu"
        aria-expanded={open}
        title={label}
        aria-label={label}
        disabled={disabled}
        onClick={() => setOpen((o) => !o)}
      >
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
          <path d="M12 5v14M5 12h14" />
        </svg>
        {warning && <span className="cn-dot" aria-hidden="true" />}
      </button>
      {open && (
        <div className="chat-menu chat-mode-menu chat-attach-menu" role="menu" aria-label={t("chat.attach")}>
          <button type="button" role="menuitem" className="chat-attach-item" onClick={pick(onPickFile)}>
            <span>{t("chat.attach.file")}</span>
            <kbd>Ctrl O</kbd>
          </button>
          <button type="button" role="menuitem" className="chat-attach-item" onClick={pick(onPasteImage)}>
            <span>{t("chat.attach.pasteImage")}</span>
            <kbd>Ctrl V</kbd>
          </button>
          {extraItems && (
            <>
              <div className="chat-attach-sep" role="separator" />
              {extraItems(close)}
            </>
          )}
        </div>
      )}
    </div>
  );
}
