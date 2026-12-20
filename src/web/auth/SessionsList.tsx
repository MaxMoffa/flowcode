import { t, useI18n } from "../../i18n";
import { useRelativeTime } from "../../newtab/useRelativeTime";
import type { SessionRow } from "./authApi";
import { describeAgent } from "./userAgent";

/** Rows of browser sessions: who, from what, when last seen, and a "Close" for the ones that are not this page's own. */
export function SessionsList({ sessions, showUser, onClose }: { sessions: SessionRow[] | null; showUser: boolean; onClose: (id: string) => void }) {
  useI18n();
  const relative = useRelativeTime();
  if (sessions === null) return <div className="account-empty">{t("account.loading")}</div>;
  if (sessions.length === 0) return <div className="account-empty">{t("account.sessions.none")}</div>;
  return (
    <>
      {sessions.map((s) => {
        const { browser, os } = describeAgent(s.ua);
        const what = [browser, os].filter(Boolean).join(t("account.sessions.on")) || t("account.sessions.unknown");
        return (
          <div key={s.id} className="account-row">
            <div className="account-row-text">
              <div className="account-row-title">{showUser ? `${s.user} · ${what}` : what}</div>
              <div className="account-row-sub">{[s.ip, s.current ? t("account.sessions.current") : relative(s.lastSeenAt)].filter(Boolean).join(" · ")}</div>
            </div>
            {!s.current && (
              <button type="button" className="settings-choice" onClick={() => onClose(s.id)}>
                {t("common.close")}
              </button>
            )}
          </div>
        );
      })}
    </>
  );
}
