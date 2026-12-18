// Browser replacement for @tauri-apps/plugin-opener.
export async function openUrl(url: string | URL, _openWith?: string): Promise<void> {
  window.open(String(url), "_blank", "noopener");
}

/** Nothing on this machine to open or reveal: the files live in the container. */
export async function openPath(_path: string, _openWith?: string): Promise<void> {}
export async function revealItemInDir(_path: string | string[]): Promise<void> {}
