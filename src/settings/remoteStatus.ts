import type { Route } from "../../shared/route";

/** What `remote_status` and the commands that change it answer. */
export interface RemoteStatus {
  enabled: boolean;
  running: boolean;
  nodeId: string | null;
  error: string | null;
  devices: RemoteDevice[];
  allowPhoneUpdate: boolean;
  lanDiscovery: boolean;
  relay: RelayStatus;
}

export interface RemoteDevice {
  id: string;
  name: string;
  createdAt: number;
  lastSeenAt: number | null;
  connected: boolean;
  route: Route | null;
  /** The device already has the relay that is waiting to take over. */
  relayReady: boolean;
}

export interface RelayStatus {
  /** The own relay in use. */
  url: string | null;
  /** The own relay waiting for the devices to learn it. */
  next: string | null;
  backup: boolean;
  onBackup: boolean;
  /** Host name of the relay connected now. */
  home: string | null;
  /** Devices that have `next`. */
  ready: number;
  /** A relay is saved but can't be read back. */
  unreadable: boolean;
}

export interface RelayProbe {
  host: string;
  ms: number;
  udp: boolean;
}
