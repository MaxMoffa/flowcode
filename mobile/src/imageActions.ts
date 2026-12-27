// Saving and sharing a picture, through Android (Kotlin `PhotosPlugin`): the WebView has neither
// Web Share nor downloads for the app's own pages.
import { invoke } from "@tauri-apps/api/core";
import { chatImageBlob } from "./chatImages";
import { imageFileName } from "./imageViewerLogic";

/** The shown picture as a file. The bytes come from the image cache: the app's CSP doesn't let `fetch` read a blob: address. */
export function imageFile(src: string, name: string): File | null {
  const blob = chatImageBlob(src);
  if (!blob) return null;
  const type = blob.type || "image/png";
  return new File([blob], imageFileName(name, type), { type });
}

const base64 = (file: File) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });

const payload = async (file: File) => ({ name: file.name, mime: file.type, data: await base64(file) });

/** Where it ended up: the Gallery, or Downloads for a format the Gallery doesn't show. */
export async function saveImage(file: File): Promise<"gallery" | "downloads"> {
  return (await invoke<{ where: "gallery" | "downloads" }>("image_save", await payload(file))).where;
}

/** Opens Android's share sheet. */
export async function shareImage(file: File): Promise<void> {
  await invoke("image_share", await payload(file));
}
