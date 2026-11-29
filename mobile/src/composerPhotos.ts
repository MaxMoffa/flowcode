import { invoke } from "@tauri-apps/api/core";

/** One recent picture: `thumb` is a small JPEG in base64. */
export interface RecentPhoto {
  id: string;
  thumb: string;
}

export interface RecentPhotos {
  granted: boolean;
  items: RecentPhoto[];
}

/** The phone's recent pictures (Kotlin `PhotosPlugin`); null where there is no such plugin (browser mock, iOS): the strip hides itself. */
export async function loadRecentPhotos(limit = 18): Promise<RecentPhotos | null> {
  try {
    return await invoke<RecentPhotos>("recent_images", { limit });
  } catch {
    return null;
  }
}

/** Asks Android for access to the photos; whether it was granted. */
export async function allowPhotos(): Promise<boolean> {
  try {
    return (await invoke<{ granted: boolean }>("photos_permission")).granted;
  } catch {
    return false;
  }
}

/** One recent picture as a File, ready for the attachment path. */
export async function readPhoto(id: string): Promise<File> {
  const f = await invoke<{ name: string; type: string; data: string }>("read_image", { id });
  const bin = atob(f.data);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new File([bytes], f.name, { type: f.type });
}
