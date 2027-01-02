import { useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useExitGhost } from "../hooks/useExitGhost";
import { useOutsideClose } from "../hooks/useOutsideClose";
import { basename } from "../lib/path";
import { useI18n } from "../i18n";
import "../dialog/modal.css";
import { equivalentOf } from "./connectorCommands";
import { refOf, removeConnectors, shortFile, type ConnEntry } from "./connectorsApi";
import { AgentTag, EquivalentBox, useEquivalentCtx, useProfileOptions } from "./connectorsUi";

/** "Rimuovere X?": one checkbox per place the server lives, nothing is removed that is not ticked. */
export function RemoveConnectorDialog({ entries, preselect, onClose, onDone }: { entries: ConnEntry[]; /** Ids already ticked when it opens. */ preselect?: string[]; onClose: () => void; onDone?: (files: string[]) => void }) {
  const { t } = useI18n();
  const exitRef = useExitGhost<HTMLDivElement>();
  const profiles = useProfileOptions();
  const ctxOf = useEquivalentCtx();
  const panelRef = useRef<HTMLDivElement>(null);
  const inflight = useRef(false);
  useOutsideClose(true, [panelRef], onClose, { escape: true });
  const [sel, setSel] = useState<string[]>(preselect ?? (entries.length === 1 ? [entries[0].id] : []));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const chosen = entries.filter((e) => sel.includes(e.id));
  const inRepo = chosen.filter((e) => e.scope === "project");
  const equiv = useMemo(
    () => chosen.flatMap((e) => equivalentOf("remove", { agent: e.agent, scope: e.scope, profile: e.profile, project: e.project, name: e.name }, null, e.file, ctxOf(e.profile))),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sel, entries],
  );
  const title = entries[0]?.name ?? "";
  const profileName = (id: string | null) => profiles.find((p) => p.id === id)?.name ?? id ?? "";
  const scopeText = (e: ConnEntry) =>
    e.scope === "user" ? t("connectors.where.global") : e.scope === "project" ? t("connectors.where.shared", { project: basename(e.project ?? "") }) : t("connectors.where.mine", { project: basename(e.project ?? "") });

  async function remove() {
    if (inflight.current) return;
    inflight.current = true;
    setBusy(true);
    setError(null);
    try {
      const files = await removeConnectors(chosen.map(refOf));
      onDone?.(files);
      onClose();
    } catch (e) {
      setError(String(e));
      inflight.current = false;
      setBusy(false);
    }
  }

  return createPortal(
    <div className="modal-backdrop" ref={exitRef} onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal-panel cn-dialog is-small" ref={panelRef} role="dialog" aria-modal="true" aria-label={t("connectors.remove.title", { name: title })}>
        <div className="cn-dialog-head">
          <h3>{t("connectors.remove.title", { name: title })}</h3>
          <button type="button" className="cn-x" aria-label={t("common.close")} onClick={onClose}>
            ×
          </button>
        </div>
        <div className="cn-dialog-body">
          <p className="cn-rmtext">{t("connectors.remove.ask", { name: title })}</p>
          {entries.map((e) => (
            <button key={e.id} type="button" className={"cn-preset" + (sel.includes(e.id) ? " is-on" : "")} onClick={() => setSel(sel.includes(e.id) ? sel.filter((x) => x !== e.id) : [...sel, e.id])}>
              <span className="cn-radio is-box" />
              <span>
                <b>
                  <AgentTag agent={e.agent} /> {scopeText(e)}
                  {e.scope !== "project" && e.profile ? ` · ${profileName(e.profile)}` : ""}
                </b>
                <small>
                  <code>{e.file}</code>
                </small>
              </span>
            </button>
          ))}
          {inRepo.length > 0 && <div className="cn-note is-warn">{t("connectors.remove.repo", { files: inRepo.map((e) => shortFile(e.file)).join(", ") })}</div>}
          {equiv.length > 0 && <EquivalentBox items={equiv} />}
          {error && <div className="cn-note is-error">{error}</div>}
        </div>
        <div className="cn-dialog-foot">
          <span className="cn-hint" />
          <button type="button" className="cn-btn" onClick={onClose}>
            {t("common.cancel")}
          </button>
          <button type="button" className="cn-btn is-danger" disabled={chosen.length === 0 || busy} onClick={() => void remove()}>
            {t("connectors.remove.confirm")}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
