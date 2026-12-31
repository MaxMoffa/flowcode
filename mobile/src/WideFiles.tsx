import { useEffect, useState } from "react";
import { formatSize, shortCwd } from "./common";
import { joinPath, useListing } from "./fileListing";
import { Ghost } from "./Ghost";
import { t } from "./i18n";
import { BackIcon, FileIcon, FolderIcon, HomeIcon } from "./icons";
import type { Tab } from "./remote";
import { useRowCap } from "./useRowCap";

/** The file explorer panel of the wide layout: browses the folder of `tab`, files open as tabs. */
export function WideFiles({ tab, activeFile, onOpenFile }: { tab: Tab | undefined; activeFile: string | null; onOpenFile: (path: string) => void }) {
  const [path, setPath] = useState("");
  const ptyId = tab?.ptyId;
  useEffect(() => setPath(""), [ptyId]);
  const entries = useListing({ ptyId: ptyId ?? "", cwd: tab?.cwd ?? "", path, setPath, enabled: !!tab });
  const cap = useRowCap(entries, path);

  if (!tab) return <div className="empty">{t("noTabs")}</div>;

  const full = shortCwd(tab.cwd) + (path ? "/" + path : "");

  return (
    <>
      <header className="w-ph">
        <button type="button" className="w-ib sm" aria-label={t("folderUp")} disabled={path === ""} onClick={() => setPath(path.split("/").slice(0, -1).join("/"))}>
          <BackIcon />
        </button>
        <span className="wf-path" title={full}>
          <bdi>{full}</bdi>
        </span>
        <button type="button" className="w-ib sm" aria-label={t("folderHome")} onClick={() => setPath("")}>
          <HomeIcon />
        </button>
      </header>
      <div className="wf-list">
        {entries === null && <Ghost kind="rows" />}
        {entries?.length === 0 && <div className="tm-empty">{t("noEntries")}</div>}
        {cap.rows?.map((e) => {
          const p = joinPath(path, e.name);
          return (
            <button key={e.name} type="button" className={"wf-row" + (e.dir ? " dir" : "") + (!e.dir && p === activeFile ? " on" : "")} onClick={() => (e.dir ? setPath(p) : onOpenFile(p))}>
              <span className="wf-ico">{e.dir ? <FolderIcon /> : <FileIcon />}</span>
              <span className="wf-name">{e.name}</span>
              {!e.dir && <span className="wf-size">{formatSize(e.size)}</span>}
            </button>
          );
        })}
        {cap.hidden > 0 && (
          <button type="button" className="tm-more" onClick={cap.showMore}>
            {t("showMoreEntries", { n: cap.hidden })}
          </button>
        )}
      </div>
    </>
  );
}
