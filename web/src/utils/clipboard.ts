export async function copyToClipboard(text: string | Promise<string>, container = document.body): Promise<void> {
  if (typeof text !== 'string') {
    if (navigator.clipboard?.write && typeof ClipboardItem !== 'undefined') {
      // Start the write while the click still grants clipboard access.
      const data = text.then((value) => new Blob([value], { type: 'text/plain' }));
      void data.catch(() => {});
      try {
        await navigator.clipboard.write([new ClipboardItem({ 'text/plain': data })]);
        return;
      } catch {
        // Retry with the resolved text on browsers that decline the item.
      }
    }
    text = await text;
  }
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    return navigator.clipboard.writeText(text).catch(() => fallbackCopy(text, container));
  }
  return fallbackCopy(text, container);
}

function fallbackCopy(text: string, container: HTMLElement): Promise<void> {
  return new Promise((resolve, reject) => {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.style.position = 'fixed';
    textarea.style.left = '-9999px';
    textarea.style.top = '-9999px';
    textarea.style.opacity = '0';
    const focused = document.activeElement;
    container.appendChild(textarea);
    textarea.focus();
    textarea.select();
    try {
      const ok = document.execCommand('copy');
      if (ok) {
        resolve();
      } else {
        reject(new Error('execCommand copy failed'));
      }
    } catch (err) {
      reject(err);
    } finally {
      textarea.remove();
      if (focused instanceof HTMLElement) focused.focus();
    }
  });
}
