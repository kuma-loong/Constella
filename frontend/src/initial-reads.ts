// The server advertises exact GET URLs before the entry module, then appends their JSON at EOF.
let remaining: Map<string, string> | undefined;
let generation = 0;

export function discardInitialReads() {
  generation++;
  remaining = new Map();
}

export function takeInitialRead<T>(url: string, signal: AbortSignal): Promise<T | null> | null {
  if (!remaining) {
    remaining = new Map();
    for (const tag of document.querySelectorAll?.<HTMLMetaElement>('meta[name="constella-initial-read"]') ?? []) {
      remaining.set(tag.content, tag.dataset.index!);
      tag.remove();
    }
  }
  const id = remaining.get(url);
  if (id === undefined) return null;
  remaining.delete(url);
  return readTail(id, signal, generation);
}

async function readTail<T>(id: string, signal: AbortSignal, start: number): Promise<T | null> {
  if (document.readyState === "loading" && !signal.aborted) {
    await new Promise<void>(resolve => {
      const timer = window.setTimeout(finish, 5000);
      function finish() {
        window.clearTimeout(timer);
        document.removeEventListener("DOMContentLoaded", finish);
        signal.removeEventListener("abort", finish);
        resolve();
      }
      document.addEventListener("DOMContentLoaded", finish, { once: true });
      signal.addEventListener("abort", finish, { once: true });
    });
  }
  const data = document.getElementById("constella-initial-read-" + id);
  try {
    return !signal.aborted && generation === start && data?.textContent ? JSON.parse(data.textContent) : null;
  } catch {
    return null;
  } finally {
    data?.remove();
  }
}
