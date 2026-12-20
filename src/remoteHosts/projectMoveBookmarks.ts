// What the client remembers about a project folder (favorites, recents) follows the project when it moves to
// another computer. The stores are per computer, so a moved folder is forgotten on the old one and remembered on
// the new one; a copy only adds the new location to the recents of the computer that received it.
import { localFavorites, remoteFavorites, type FavoritesStore } from "../favorites/favoritesStore";
import { forgetRecentFolder } from "../newtab/recentTerminals";
import { forgetRemoteRecent, recordRemoteRecent } from "./remoteNewTabSource";

const LOCAL = "local";

/** The lists a move touches; replaced in tests. */
export interface BookmarkOps {
  favorites: (end: string) => Pick<FavoritesStore, "isFavorite" | "add" | "remove">;
  forgetRecent: (end: string, path: string) => void;
  /** Remembers a folder of a computer's recents (this PC keeps recents of typed commands only: nothing to add). */
  addRecent: (end: string, path: string) => void;
}

export const defaultBookmarkOps: BookmarkOps = {
  favorites: (end) => (end === LOCAL ? localFavorites : remoteFavorites(end)),
  forgetRecent: (end, path) => (end === LOCAL ? forgetRecentFolder(path) : forgetRemoteRecent(end, path)),
  addRecent: (end, path) => {
    if (end !== LOCAL) recordRemoteRecent(end, path);
  },
};

/** `source` / `target` are `"local"` or a host id. After a move the old folder's favorite and recents are replaced by the new location; after a copy the new location is added to the target's recents. */
export function relocateBookmarks(change: { source: string; oldPath: string; target: string; newPath: string; moved: boolean }, ops: BookmarkOps = defaultBookmarkOps) {
  const { source, oldPath, target, newPath, moved } = change;
  if (moved) {
    const from = ops.favorites(source);
    if (from.isFavorite(oldPath)) {
      from.remove(oldPath);
      ops.favorites(target).add(newPath);
    }
    ops.forgetRecent(source, oldPath);
  }
  ops.addRecent(target, newPath);
}
