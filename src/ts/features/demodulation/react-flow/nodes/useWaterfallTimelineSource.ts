import { useEffect, useMemo } from "react";
import { useAppSelector } from "@n-apt/redux";
import { fileFrameRuntime } from "@n-apt/app/infrastructure/visualization/frameRuntime";
import { useActivePresentationFrameRef } from "@n-apt/app/infrastructure/visualization/useActivePresentationFrame";
import { getSourcePresentationSessionKey } from "@n-apt/spectrum/public/liveSourceLifecycle";
import {
  createWaterfallSourceFeed,
  type WaterfallFrameRef,
} from "./waterfallSourceBuffer";

const liveSourceKeys = new WeakMap<WaterfallFrameRef, string>();
let nextLiveSourceId = 0;

const getLiveSourceKey = (frameRef: WaterfallFrameRef): string => {
  const existingKey = liveSourceKeys.get(frameRef);
  if (existingKey) return existingKey;
  const key = `live:${++nextLiveSourceId}`;
  liveSourceKeys.set(frameRef, key);
  return key;
};

/** The live frame ref identifies the source and RX/TX slot. */
export const useWaterfallTimelineKey = (
  sourceMode: "live" | "file",
  frameRef: WaterfallFrameRef,
): string => {
  const fileKey = useAppSelector((state) =>
    sourceMode === "file"
      ? getSourcePresentationSessionKey({
          sourceMode,
          selectedFiles: state.waterfall?.selectedFiles ?? [],
          stitchTrigger: state.waterfall?.stitchTrigger,
        })
      : null,
  );
  return fileKey ?? getLiveSourceKey(frameRef);
};

/** Keep collecting the active source even when no waterfall is mounted. */
export const useActiveWaterfallTimeline = (): void => {
  const sourceMode = useAppSelector((state) => state.waterfall?.sourceMode ?? "live");
  const liveFrameRef = useActivePresentationFrameRef();
  const frameRef = sourceMode === "file" ? fileFrameRuntime.ref : liveFrameRef;
  const key = useWaterfallTimelineKey(sourceMode, frameRef);
  const feed = useMemo(
    () => createWaterfallSourceFeed(key, frameRef, "level"),
    [key, frameRef],
  );
  useEffect(() => feed.retainTimeline(), [feed]);
};
