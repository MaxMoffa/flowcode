import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installSpaceStorage, readBool, readJson, readString, removeKey, storageKeys, writeBool, writeJson, writeString } from "./storage";

function fakeLocalStorage() {
  const data = new Map<string, string>();
  const ls = {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
  };
  // `Object.keys(localStorage)` lists the stored keys.
  return new Proxy(ls, { ownKeys: () => [...data.keys()], getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true }) });
}

describe("storage choke point, standalone", () => {
  beforeEach(() => void vi.stubGlobal("localStorage", fakeLocalStorage()));
  afterEach(() => void vi.unstubAllGlobals());

  it("is localStorage", () => {
    writeString("flowcode.a", "1");
    writeBool("flowcode.b", true);
    expect(localStorage.getItem("flowcode.a")).toBe("1");
    expect(readBool("flowcode.b", false)).toBe(true);
    expect(storageKeys().sort()).toEqual(["flowcode.a", "flowcode.b"]);
    removeKey("flowcode.a");
    expect(readString("flowcode.a")).toBeNull();
  });

  it("never throws when storage is blocked", () => {
    const blocked = () => {
      throw new Error("blocked");
    };
    vi.stubGlobal("localStorage", new Proxy({}, { get: () => blocked, ownKeys: blocked }));
    expect(readString("x")).toBeNull();
    expect(() => writeString("x", "1")).not.toThrow();
    expect(storageKeys()).toEqual([]);
  });
});

describe("storage choke point, inside Flow", () => {
  let undo: () => void = () => {};
  afterEach(() => {
    undo();
    vi.unstubAllGlobals();
  });

  it("reads what Flow kept, writes through, and never touches localStorage", () => {
    const touched = vi.fn();
    vi.stubGlobal("localStorage", new Proxy({}, { get: () => touched, has: () => true }));
    const saved: Record<string, string>[] = [];
    undo = installSpaceStorage({ "flowcode.theme": "dark" }, (all) => saved.push(all));

    expect(readString("flowcode.theme")).toBe("dark");
    expect(readString("flowcode.nothing")).toBeNull();
    writeJson("flowcode.list", [1, 2]);
    expect(readJson("flowcode.list", (v): v is number[] => Array.isArray(v), [])).toEqual([1, 2]);
    expect(storageKeys().sort()).toEqual(["flowcode.list", "flowcode.theme"]);
    expect(saved[saved.length - 1]).toEqual({ "flowcode.theme": "dark", "flowcode.list": "[1,2]" });

    removeKey("flowcode.theme");
    expect(saved[saved.length - 1]).toEqual({ "flowcode.list": "[1,2]" });
    expect(touched).not.toHaveBeenCalled();
  });

  it("does not write again for an unchanged value or a missing key", () => {
    const persist = vi.fn();
    undo = installSpaceStorage({ k: "v" }, persist);
    writeString("k", "v");
    removeKey("absent");
    expect(persist).not.toHaveBeenCalled();
  });

  it("goes back to localStorage when undone", () => {
    vi.stubGlobal("localStorage", fakeLocalStorage());
    installSpaceStorage({ k: "flow" }, () => {})();
    expect(readString("k")).toBeNull();
  });
});
