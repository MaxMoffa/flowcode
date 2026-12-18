// Browser replacement for @tauri-apps/api/webviewWindow.
import { fakeWindow, getCurrentWindow } from "./window";

export const getCurrentWebviewWindow = () => getCurrentWindow();
export const getAllWebviewWindows = async () => [getCurrentWindow()];

export class WebviewWindow {
  constructor(public label: string = "main", _options?: unknown) {
    return fakeWindow<WebviewWindow>();
  }
  static getCurrent = () => getCurrentWindow();
  static getAll = async () => [getCurrentWindow()];
  static getByLabel = async (_label: string) => null;
}
