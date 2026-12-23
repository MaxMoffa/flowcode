import { createStore } from "../lib/externalStore";

/** The folder picked in each host's launcher: the side panel shows it while no tab is in front. */
const folders = createStore<Readonly<Record<string, string>>>({});

export const launcherFolderOf = (hostId: string): string | null => folders.get()[hostId] ?? null;
export function setLauncherFolder(hostId: string, path: string) {
  if (launcherFolderOf(hostId) !== path) folders.update((prev) => ({ ...prev, [hostId]: path }));
}
export const useLauncherFolder = (hostId: string): string | null => folders.use()[hostId] ?? null;
