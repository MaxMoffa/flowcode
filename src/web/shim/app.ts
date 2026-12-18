// Browser replacement for @tauri-apps/api/app.
import { hostLink } from "../hostLink";

/** The container's version (what its `ready` told), "web" until then. */
export const getVersion = async (): Promise<string> => hostLink().hostInfo().appVersion ?? "web";
export const getName = async (): Promise<string> => "Flowcode";
export const getTauriVersion = async (): Promise<string> => "web";
export const getIdentifier = async (): Promise<string> => "web.flowcode";
export const setTheme = async (): Promise<void> => {};
export const setDockVisibility = async (): Promise<void> => {};
export const defaultWindowIcon = async () => null;
export const onBackButtonPress = async () => ({ unregister: async () => {} });
