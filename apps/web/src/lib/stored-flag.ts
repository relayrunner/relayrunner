import { useSyncExternalStore } from "react";

// Choices kept per browser, such as a collapsed sidebar or a panel's width. Storage can be blocked,
// in which case a choice reads as unset and just won't outlast the tab.

export function readFlag(key: string) {
  try {
    return localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

export function saveFlag(key: string, on: boolean) {
  saveValue(key, on ? "1" : null);
}

// Flags set with setStoredFlag, so each component that reads one with useStoredFlag updates at once.
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  // Also follow changes made in other tabs.
  window.addEventListener("storage", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", listener);
  };
}

/** Saves a flag and updates every component reading it with useStoredFlag. */
export function setStoredFlag(key: string, on: boolean) {
  saveFlag(key, on);
  for (const listener of listeners) listener();
}

/** A saved flag, updating when setStoredFlag (here or in another tab) changes it. False for no key. */
export function useStoredFlag(key: string | undefined) {
  return useSyncExternalStore(
    subscribe,
    () => key !== undefined && readFlag(key),
    () => false,
  );
}

/** A yes or no the user picked, or null when they haven't, so the caller's default applies. */
export function readChoice(key: string) {
  try {
    const value = localStorage.getItem(key);
    return value === null ? null : value === "1";
  } catch {
    return null;
  }
}

export function saveChoice(key: string, on: boolean) {
  saveValue(key, on ? "1" : "0");
}

export function readNumber(key: string) {
  try {
    const value = Number(localStorage.getItem(key) ?? NaN);
    return Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

export function saveNumber(key: string, value: number | null) {
  saveValue(key, value === null ? null : String(value));
}

function saveValue(key: string, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // Blocked: see above.
  }
}
