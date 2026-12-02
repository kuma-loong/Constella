import { discardInitialReads, takeInitialRead } from "./initial-reads";
export class RequestError extends Error {
  constructor(public status: number, public payload?: unknown, public requestId?: string) {
    super(`Request failed (${status})`);
  }
}

export const AUTHENTICATION_REQUIRED = "constella:authentication-required";

export function requestAuthentication() {
  window.dispatchEvent(new Event(AUTHENTICATION_REQUIRED));
}

export class HistoryTimeout extends Error {}

type FetchOptions = RequestInit & { monitorDownload?: boolean };

export async function fetchJson<T>(url: string, { monitorDownload, ...options }: FetchOptions = {}): Promise<T> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  options.signal?.addEventListener("abort", abort, { once: true });
  if (options.signal?.aborted) controller.abort();
  let timedOut = false;
  let receivedBytes = 0;
  let responseStarted = false;
  const timeout = () => { timedOut = true; abort(); };
  let timer = window.setTimeout(timeout, 15_000);
  const deadline = monitorDownload ? window.setTimeout(timeout, 120_000) : undefined;
  try {
    if (options.method && options.method !== "GET") {
      discardInitialReads();
    } else {
      const pending = takeInitialRead<T>(url, controller.signal);
      if (pending) {
        const initial = await pending;
        if (initial !== null) return initial;
      }
    }
    const headers = new Headers(options.headers);
    headers.set("X-Requested-With", "XMLHttpRequest");
    const response = await fetch(url, {
      cache: "no-store", credentials: "same-origin", ...options, headers, signal: controller.signal,
    });
    responseStarted = true;
    if (response.status === 401) requestAuthentication();
    if (!response.ok) throw new RequestError(
      response.status, await response.json().catch(() => null), response.headers?.get("x-request-id") || undefined,
    );
    if (!monitorDownload || !response.body) return await response.json() as T;
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const chunks: string[] = [];
    try {
      while (true) {
        window.clearTimeout(timer);
        timer = window.setTimeout(timeout, 15_000);
        const { done, value } = await reader.read();
        if (done) break;
        receivedBytes += value.byteLength;
        chunks.push(decoder.decode(value, { stream: true }));
      }
      chunks.push(decoder.decode());
      return JSON.parse(chunks.join("")) as T;
    } finally {
      reader.releaseLock();
    }
  } catch (error) {
    if (monitorDownload && timedOut && !options.signal?.aborted) {
      throw new HistoryTimeout(responseStarted
        ? `Timed out reading response after ${receivedBytes} bytes`
        : "Timed out waiting for response headers");
    }
    throw error;
  } finally {
    if (deadline !== undefined) window.clearTimeout(deadline);
    window.clearTimeout(timer);
    options.signal?.removeEventListener("abort", abort);
  }
}
