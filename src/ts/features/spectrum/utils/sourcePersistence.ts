import type { SourceInfo } from "@n-apt/consts/schemas/websocket";

export const SOURCE_VIEW_STORAGE_PREFIX = "napt-spectrum-view-v1";
export const SOURCE_SELECTION_STORAGE_KEY = "napt-spectrum-selected-source-v1";

const DEFAULT_SOURCE_SCOPE = "default";

const normalizeSourceScope = (sourceId?: string | null): string => {
  const trimmed = sourceId?.trim();
  return trimmed ? trimmed : DEFAULT_SOURCE_SCOPE;
};

export const getSourceViewStorageKey = (sourceId?: string | null): string => {
  return `${SOURCE_VIEW_STORAGE_PREFIX}:${normalizeSourceScope(sourceId)}`;
};

export const getSourceStorageIdentity = (
  source?: Pick<SourceInfo, "id" | "serial_number" | "stream_key"> | null,
): string | null => {
  const streamKey = source?.stream_key?.trim();
  if (streamKey) {
    return streamKey;
  }

  const serial = source?.serial_number?.trim();
  if (serial) {
    return serial;
  }

  const id = source?.id?.trim();
  return id || null;
};

export const getSourceViewStorageKeyForSource = (
  source?: Pick<SourceInfo, "id" | "serial_number" | "stream_key"> | null,
): string => {
  return getSourceViewStorageKey(getSourceStorageIdentity(source));
};

/** Separate live waterfall history for each device and receive/transmit mode. */
export const getVisualizerSessionKey = (
  source: Pick<SourceInfo, "id" | "serial_number" | "stream_key"> | null | undefined,
  mode: "rx" | "tx",
): string => `${getSourceViewStorageKeyForSource(source)}:${mode}`;

export const getSourceSelectionStorageKey = (): string => {
  return SOURCE_SELECTION_STORAGE_KEY;
};

const safeReadStorage = (key: string): string | null => {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
};

const safeWriteStorage = (key: string, value: string): void => {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Ignore storage failures in private mode / quota exhaustion.
  }
};

const safeReadSessionStorage = (key: string): string | null => {
  if (typeof window === "undefined") return null;
  try {
    return window.sessionStorage.getItem(key);
  } catch {
    return null;
  }
};

const safeWriteSessionStorage = (key: string, value: string): void => {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(key, value);
  } catch {
    // Ignore storage failures in private mode / quota exhaustion.
  }
};

export const loadStoredJson = <T>(key: string): T | null => {
  const raw = safeReadStorage(key);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
};

export const loadStoredActiveSignalArea = (sourceId: string): string | null =>
  loadStoredJson<{ activeSignalArea?: string | null }>(
    getSourceViewStorageKey(sourceId),
  )?.activeSignalArea ?? null;

export const saveStoredJson = (key: string, value: unknown): void => {
  safeWriteStorage(key, JSON.stringify(value));
};

export const loadSelectedSourceId = (): string | null => {
  // Source selection is presentation state, not a shared device command.
  // Keep it in sessionStorage so a reload in this tab is restored, while a
  // second client starts from the backend's normal first-source selection.
  const stored = safeReadSessionStorage(SOURCE_SELECTION_STORAGE_KEY);
  return stored && stored.trim() ? stored : null;
};

export const saveSelectedSourceId = (sourceId: string | null): void => {
  if (!sourceId) return;
  safeWriteSessionStorage(SOURCE_SELECTION_STORAGE_KEY, sourceId);
};

/**
 * The initial Redux source can be an optimistic backend fallback. Do not
 * persist it over a stored tab selection while inventory hydration is about
 * to restore that selection.
 */
export const shouldSkipSelectedSourcePersistence = ({
  pendingHydrationSourceId,
  currentSelectedSourceId,
}: {
  pendingHydrationSourceId: string | null;
  currentSelectedSourceId: string | null;
}): boolean =>
  !!pendingHydrationSourceId &&
  pendingHydrationSourceId !== currentSelectedSourceId;
