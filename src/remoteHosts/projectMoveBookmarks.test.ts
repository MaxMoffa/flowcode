import { describe, expect, it, vi } from "vitest";

vi.mock("../favorites/favoritesStore", () => ({ localFavorites: {}, remoteFavorites: () => ({}) }));
vi.mock("../newtab/recentTerminals", () => ({ forgetRecentFolder: () => {} }));
vi.mock("./remoteNewTabSource", () => ({ forgetRemoteRecent: () => {}, recordRemoteRecent: () => {} }));

import { relocateBookmarks, type BookmarkOps } from "./projectMoveBookmarks";

function fake(favorites: Record<string, string[]>) {
  const calls: string[] = [];
  const ops: BookmarkOps = {
    favorites: (end) => ({
      isFavorite: (p) => (favorites[end] ?? []).includes(p),
      add: (p) => {
        favorites[end] = [...(favorites[end] ?? []), p];
        calls.push(`fav+ ${end} ${p}`);
      },
      remove: (p) => {
        favorites[end] = (favorites[end] ?? []).filter((x) => x !== p);
        calls.push(`fav- ${end} ${p}`);
      },
    }),
    forgetRecent: (end, p) => calls.push(`recent- ${end} ${p}`),
    addRecent: (end, p) => calls.push(`recent+ ${end} ${p}`),
  };
  return { ops, calls, favorites };
}

describe("bookmarks follow a moved project", () => {
  it("a move replaces the favorite and the recent of the old folder with the new location", () => {
    const { ops, calls, favorites } = fake({ local: ["C:\work\app"] });
    relocateBookmarks({ source: "local", oldPath: "C:\work\app", target: "h1", newPath: "/home/u/progetti/app", moved: true }, ops);
    expect(favorites.local).toEqual([]);
    expect(favorites.h1).toEqual(["/home/u/progetti/app"]);
    expect(calls).toContain("recent- local C:\work\app");
    expect(calls).toContain("recent+ h1 /home/u/progetti/app");
  });

  it("a folder that was not a favorite does not become one", () => {
    const { ops, favorites } = fake({});
    relocateBookmarks({ source: "h1", oldPath: "/a", target: "local", newPath: "C:\a", moved: true }, ops);
    expect(favorites.local).toBeUndefined();
  });

  it("a copy leaves the old entries alone and only adds the new location to the target's recents", () => {
    const { ops, calls, favorites } = fake({ local: ["C:\work\app"] });
    relocateBookmarks({ source: "local", oldPath: "C:\work\app", target: "h1", newPath: "/p/app", moved: false }, ops);
    expect(favorites.local).toEqual(["C:\work\app"]);
    expect(calls).toEqual(["recent+ h1 /p/app"]);
  });
});
