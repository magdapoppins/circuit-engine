// The customer's API key, kept in this browser's localStorage (never in the repo, never in a URL we print).
const KEY = "partsdesk.apiKey";
const listeners = new Set<() => void>();

export const apiKeyStore = {
  subscribe(listener: () => void) {
    listeners.add(listener);
    window.addEventListener("storage", listener);
    return () => {
      listeners.delete(listener);
      window.removeEventListener("storage", listener);
    };
  },
  get(): string {
    try {
      return window.localStorage.getItem(KEY) ?? "";
    } catch {
      return "";
    }
  },
  getServer: () => "",
  set(value: string) {
    try {
      if (value) window.localStorage.setItem(KEY, value);
      else window.localStorage.removeItem(KEY);
    } catch {
      // private mode: the key lives for this page only
    }
    listeners.forEach((l) => l());
  },
};
