import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({
  effects: [] as (() => void | (() => void))[],
  handler: null as null | (() => void),
  register: vi.fn(),
  unregister: vi.fn(),
}));
vi.mock("react", () => ({
  useRef: <T,>(value: T) => ({ current: value }),
  useEffect: (effect: () => void | (() => void)) => { mock.effects.push(effect); },
}));
vi.mock("@tauri-apps/api/app", () => ({
  onBackButtonPress: (h: () => void) => {
    mock.register();
    mock.handler = h;
    return Promise.resolve({ unregister: () => { mock.unregister(); return Promise.resolve(); } });
  },
}));

let mod: typeof import("./back");

const mount = (callback = vi.fn()) => {
  mod.useBackHandler(true, callback);
  return { close: mock.effects[mock.effects.length - 1]() as () => void, callback };
};

async function load(tauri: boolean) {
  vi.resetModules();
  mock.effects = [];
  mock.handler = null;
  mock.register.mockClear();
  mock.unregister.mockClear();
  vi.stubGlobal("window", tauri ? { __TAURI_INTERNALS__: {} } : {});
  mod = await import("./back");
}

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("back stack", () => {
  beforeEach(() => load(false));

  it("sends Back to the topmost layer only, then to the next one", () => {
    const page = mount();
    const sheet = mount();
    expect(mod.pressBack()).toBe(true);
    expect(sheet.callback).toHaveBeenCalledOnce();
    expect(page.callback).not.toHaveBeenCalled();
    sheet.close();
    mod.pressBack();
    expect(page.callback).toHaveBeenCalledOnce();
  });

  it("a layer closed by other means leaves the stack and does not swallow the next Back", () => {
    const page = mount();
    const menu = mount();
    menu.close();
    mod.pressBack();
    expect(menu.callback).not.toHaveBeenCalled();
    expect(page.callback).toHaveBeenCalledOnce();
  });

  it("an out-of-order close keeps the others in order", () => {
    const a = mount();
    const b = mount();
    const c = mount();
    b.close();
    mod.pressBack();
    expect(c.callback).toHaveBeenCalledOnce();
    c.close();
    mod.pressBack();
    expect(a.callback).toHaveBeenCalledOnce();
  });

  it("on the root (no layer) Back is not handled, so the app exits", () => {
    expect(mod.pressBack()).toBe(false);
    mount().close();
    expect(mod.pressBack()).toBe(false);
  });

  it("nested pages unwind step by step: sheet, subpage, page", () => {
    const order: string[] = [];
    const layers = ["page", "section", "sheet"].map((n) => mount(vi.fn(() => order.push(n))));
    for (let i = layers.length - 1; i >= 0; i--) {
      mod.pressBack();
      layers[i].close();
    }
    expect(order).toEqual(["sheet", "section", "page"]);
    expect(mod.pressBack()).toBe(false);
  });

  it("is reachable as window.__flowcodeBack outside Tauri", () => {
    const l = mount();
    (window as unknown as { __flowcodeBack: () => boolean }).__flowcodeBack();
    expect(l.callback).toHaveBeenCalledOnce();
  });
});

describe("tauri listener", () => {
  beforeEach(async () => { vi.useFakeTimers(); await load(true); });

  it("listens only while a layer is active and routes presses to the stack", async () => {
    expect(mock.register).not.toHaveBeenCalled();
    const l = mount();
    mount();
    expect(mock.register).toHaveBeenCalledOnce();
    mock.handler!();
    expect(l.callback).not.toHaveBeenCalled();
  });

  it("drops the listener once idle, but not across a close/open burst", async () => {
    const a = mount();
    a.close();
    const b = mount();
    await vi.advanceTimersByTimeAsync(200);
    expect(mock.unregister).not.toHaveBeenCalled();
    b.close();
    await vi.advanceTimersByTimeAsync(200);
    expect(mock.unregister).toHaveBeenCalledOnce();
    mount();
    expect(mock.register).toHaveBeenCalledTimes(2);
  });
});
