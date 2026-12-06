/** Runs the cut action only after the clipboard has accepted the selected text. */
export function copySelectedText(event: ClipboardEvent, text: string, onCopied?: () => void): void {
  if (!text) return;
  if (event.clipboardData) {
    event.preventDefault();
    event.clipboardData.setData('text/plain', text);
    onCopied?.();
    return;
  }
  if (navigator.clipboard?.writeText) {
    event.preventDefault();
    void navigator.clipboard.writeText(text).then(onCopied, () => {});
  }
}
