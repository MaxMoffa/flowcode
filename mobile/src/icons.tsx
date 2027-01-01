// 20px stroke icons, inline so the app needs no icon font or network. The last
// three are used only by the terminal page.
import type { ReactNode } from "react";
import { AGENT_LOGOS } from "../../shared/agentLogos";

export function Svg({ children, size = 20, strokeWidth = 1.8 }: { children: ReactNode; size?: number; strokeWidth?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {children}
    </svg>
  );
}

export const AgentsIcon = () => (
  <Svg>
    <rect x="4" y="7" width="16" height="12" rx="4" />
    <path d="M12 7V4" />
    <circle cx="12" cy="3.5" r="0.6" />
    <circle cx="9" cy="13" r="0.8" />
    <circle cx="15" cy="13" r="0.8" />
  </Svg>
);

/** The desktop's sidebar toggle: filled left pane while the sidebar shows, a dot while it is hidden over Git changes. */
export const PanelLeftIcon = ({ filled, dot }: { filled?: boolean; dot?: boolean }) => (
  <>
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3.5" y="4.5" width="17" height="15" rx="2.5" />
      <path d="M9.5 4.5v15" />
      {filled && <path d="M6 4.5h3.5v15H6a2.5 2.5 0 0 1-2.5-2.5V7A2.5 2.5 0 0 1 6 4.5z" fill="currentColor" stroke="none" opacity=".45" />}
    </svg>
    {dot && <span className="w-ib-dot" aria-hidden="true" />}
  </>
);

export const TerminalIcon = () => (
  <Svg>
    <rect x="3" y="5" width="18" height="14" rx="3" />
    <path d="m7.5 10 2.5 2-2.5 2" />
    <path d="M13 14.5h3.5" />
  </Svg>
);

export const FolderIcon = () => (
  <Svg>
    <path d="M3.5 7.5a2 2 0 0 1 2-2h3.6l2 2.2h7.4a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z" />
  </Svg>
);

export const FileIcon = () => (
  <Svg>
    <path d="M7 3.5h6.5L18 8v11a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 6 19V5A1.5 1.5 0 0 1 7.500 3.500z" />
    <path d="M13.500 3.500V8H18" />
  </Svg>
);

export const BoltIcon = () => (
  <Svg>
    <path d="M13 3 5.500 13.500H11L10 21l7.500-10.500H12z" />
  </Svg>
);

export const BackIcon = () => (
  <Svg size={22}>
    <path d="m14.500 6-6 6 6 6" />
  </Svg>
);

export const ChevronIcon = () => (
  <Svg size={18}>
    <path d="m9.500 6 6 6-6 6" />
  </Svg>
);

export const ArrowUpRightIcon = () => (
  <Svg size={16}>
    <path d="M7 17 17 7M9 7h8v8" />
  </Svg>
);

export const QrIcon = () => (
  <Svg>
    <path d="M4 8V6a2 2 0 0 1 2-2h2M16 4h2a2 2 0 0 1 2 2v2M20 16v2a2 2 0 0 1-2 2h-2M8 20H6a2 2 0 0 1-2-2v-2" />
    <path d="M8 12h8" />
  </Svg>
);

export const SlidersIcon = () => (
  <Svg>
    <path d="M4 7h9M17 7h3M4 17h3M11 17h9" />
    <circle cx="15" cy="7" r="2" />
    <circle cx="9" cy="17" r="2" />
  </Svg>
);

export const CloseIcon = () => (
  <Svg>
    <path d="m6 6 12 12M18 6 6 18" />
  </Svg>
);

/** A clock running back: the history. */
export const HistoryIcon = () => (
  <Svg size={21}>
    <path d="M4.5 9A8 8 0 1 1 4 12M4 5v4h4M12 8v4.5l3 1.8" />
  </Svg>
);

export const DotsIcon = () => (
  <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <circle cx="5" cy="12" r="1.8" />
    <circle cx="12" cy="12" r="1.8" />
    <circle cx="19" cy="12" r="1.8" />
  </svg>
);

export const KeyboardIcon = ({ size = 20 }: { size?: number }) => (
  <Svg size={size}>
    <rect x="3" y="6" width="18" height="12" rx="3" />
    <path d="M7 10h.01M11 10h.01M15 10h.01M7 14h10" />
  </Svg>
);

export const PinIcon = () => (
  <Svg>
    <path d="M9 4h6l-1 6 3 3v2H7v-2l3-3-1-6zM12 15v5" />
  </Svg>
);

export const PlusIcon = () => (
  <Svg size={18} strokeWidth={2.2}>
    <path d="M12 5v14M5 12h14" />
  </Svg>
);

/** An agent CLI's mark (filled), or null for an unknown CLI. */
export function AgentLogo({ cli, size = 18 }: { cli: string; size?: number }) {
  const logo = AGENT_LOGOS[cli as keyof typeof AGENT_LOGOS];
  if (!logo) return null;
  return (
    <svg width={size} height={size} viewBox={logo.viewBox} aria-hidden="true">
      <path d={logo.path} fill="currentColor" />
    </svg>
  );
}

/** A quick action's mark: the agent's logo, else the plugin's own path, else a bolt. */
export function ActionIcon({ action }: { action: { icon?: string; cli?: string } }) {
  if (action.cli && action.cli in AGENT_LOGOS) return <AgentLogo cli={action.cli} />;
  if (action.icon)
    return (
      <Svg>
        <path d={action.icon} />
      </Svg>
    );
  return <BoltIcon />;
}

export const HomeIcon = () => (
  <Svg>
    <path d="M4 11.5 12 5l8 6.5V19a1 1 0 0 1-1 1h-4.5v-5h-5v5H5a1 1 0 0 1-1-1z" />
  </Svg>
);

export const GridIcon = () => (
  <Svg>
    <rect x="4" y="4" width="6.500" height="6.500" rx="1.500" />
    <rect x="13.500" y="4" width="6.500" height="6.500" rx="1.500" />
    <rect x="4" y="13.500" width="6.500" height="6.500" rx="1.500" />
    <rect x="13.500" y="13.500" width="6.500" height="6.500" rx="1.500" />
  </Svg>
);

export const KebabIcon = () => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <circle cx="12" cy="5.500" r="1.600" />
    <circle cx="12" cy="12" r="1.600" />
    <circle cx="12" cy="18.500" r="1.600" />
  </svg>
);

export const MonitorIcon = () => (
  <Svg size={18}>
    <rect x="3" y="5" width="18" height="12" rx="2" />
    <path d="M8 20h8" />
  </Svg>
);

export const ChevronDownIcon = () => (
  <Svg size={16}>
    <path d="m6 9 6 6 6-6" />
  </Svg>
);

export const ArrowDownIcon = () => (
  <Svg>
    <path d="M12 5v14M6 13l6 6 6-6" />
  </Svg>
);

export const StopIcon = () => (
  <Svg>
    <rect x="6" y="6" width="12" height="12" rx="2" />
  </Svg>
);

export const PencilIcon = () => (
  <Svg>
    <path d="M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16v4z" />
    <path d="M13.5 6.5l4 4" />
  </Svg>
);

export const SwapIcon = () => (
  <Svg>
    <path d="M4 8h15M15 4l4 4-4 4" />
    <path d="M20 16H5M9 12l-4 4 4 4" />
  </Svg>
);

export const CopyIcon = () => (
  <Svg>
    <rect x="8" y="8" width="11" height="11" rx="2" />
    <path d="M5 15V6a1 1 0 0 1 1-1h9" />
  </Svg>
);

export const GlobeIcon = () => (
  <Svg>
    <circle cx="12" cy="12" r="9" />
    <path d="M3 12h18" />
    <path d="M12 3c2.6 2.6 3.8 5.6 3.8 9s-1.2 6.4-3.8 9c-2.6-2.6-3.8-5.6-3.8-9S9.4 5.6 12 3Z" />
  </Svg>
);

export const RefreshIcon = () => (
  <Svg>
    <path d="M19.500 12a7.500 7.500 0 1 1-2.200-5.300" />
    <path d="M19.500 4.500v4h-4" />
  </Svg>
);

export const CheckIcon = () => (
  <Svg>
    <path d="m5 12.5 4.5 4.5L19 7.5" />
  </Svg>
);

export const ChatIcon = ({ size = 20 }: { size?: number }) => (
  <Svg size={size}>
    <path d="M5 5.500h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-7l-4.500 3.500V17.500H5a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2z" />
  </Svg>
);

export const SendIcon = () => (
  <Svg strokeWidth={2.2}>
    <path d="M12 19V5M6 11l6-6 6 6" />
  </Svg>
);

export const EyeIcon = () => (
  <Svg>
    <path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z" />
    <circle cx="12" cy="12" r="3" />
  </Svg>
);

/** Larger phone / computer glyphs for the link screen's hero. */
export const PhoneTileIcon = () => (
  <Svg size={26} strokeWidth={1.7}>
    <rect x="7" y="2.5" width="10" height="19" rx="2.5" />
    <path d="M11 18.5h2" />
  </Svg>
);

export const MonitorTileIcon = () => (
  <Svg size={26} strokeWidth={1.7}>
    <rect x="3" y="4" width="18" height="12" rx="2.5" />
    <path d="M9 20h6M12 16v4" />
  </Svg>
);
