/** Copies `text`; true only when it really reached the clipboard. `navigator.clipboard` is missing on a page
 * served over plain http (a NAS on the LAN): the old way still works there, inside a click. */
export async function copyText(text: string): Promise<boolean> {
  if (navigator.clipboard) {
    return navigator.clipboard.writeText(text).then(
      () => true,
      () => false,
    );
  }
  const field = document.body.appendChild(document.createElement("textarea"));
  field.value = text;
  field.select();
  try {
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    field.remove();
  }
}
