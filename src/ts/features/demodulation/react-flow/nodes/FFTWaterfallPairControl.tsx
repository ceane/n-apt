import React, { useCallback, useEffect } from "react";
import { useReactFlow, useStore, type Node } from "@xyflow/react";
import styled from "styled-components";
import { shallow } from "zustand/shallow";

interface PairNodeData extends Record<string, unknown> {
  fftOptions?: boolean;
  waterfallOptions?: boolean;
  analysisOptions?: boolean;
  fftWaterfallPairId?: string;
  fftWaterfallPairRole?: "fft" | "waterfall";
  fftWaterfallDetached?: boolean;
  fftWaterfallDetachedPosition?: { x: number; y: number };
}

const isOrphanedPairNode = (candidate: Node, nodes: Node[]): boolean => {
  const candidateData = candidate.data as PairNodeData;
  return Boolean(
    candidateData.fftWaterfallPairId &&
      !nodes.some(
        (other) =>
          other.id !== candidate.id &&
          (other.data as PairNodeData).fftWaterfallPairId ===
            candidateData.fftWaterfallPairId &&
          (other.data as PairNodeData).fftWaterfallPairRole !==
            candidateData.fftWaterfallPairRole,
      ),
  );
};
const getAttachedFftHeight = (fftNode: Node): number => {
  const element = document.querySelector<HTMLElement>(
    `[data-nodeid="${CSS.escape(fftNode.id)}"]`,
  );
  const measuredHeight =
    element?.offsetHeight ??
    (fftNode as Node & { measured?: { height?: number } }).measured?.height ??
    400;
  if (!element) return measuredHeight;

  const style = window.getComputedStyle(element);
  const detachedPadding =
    Number.parseFloat(style.paddingTop) + Number.parseFloat(style.paddingBottom);
  const detachedBottomBorder = Number.parseFloat(style.borderBottomWidth);
  // Pairing removes the detached node's full padding and border, then adds
  // only the 8px top seam. Account for that before using React Flow's cached
  // detached height to position the waterfall.
  return Math.max(1, measuredHeight - detachedPadding + 8 - detachedBottomBorder);
};

const PairButton = styled.button<{ $paired?: boolean }>`
  position: absolute;
  top: 8px;
  right: ${({ $paired }) => ($paired ? "16px" : "12px")};
  z-index: 5;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 28px;
  margin: 0;
  padding: 5px 10px;
  border: 1px solid ${({ theme }) => theme.colors?.primary || "#00d4ff"};
  border-radius: 7px;
  color: ${({ theme }) => theme.colors?.primary || "#00d4ff"};
  background: ${({ theme }) => theme.colors?.surface || "#fff"};
  font: 600 11px/1 ${({ theme }) => theme.typography?.mono || "monospace"};
  width: auto;
  box-sizing: border-box;
  text-align: center;
  white-space: nowrap;
  box-shadow: 0 1px 3px rgb(15 23 42 / 12%);
  cursor: pointer;

  &:hover {
    background: ${({ theme }) => theme.activeBackground || "#e6faff"};
  }

  &:focus-visible {
    outline: 2px solid ${({ theme }) => theme.colors?.primary || "#00d4ff"};
    outline-offset: 2px;
  }
`;

export const FFTWaterfallPairControl: React.FC<{
  id: string;
  role: "fft" | "waterfall";
  pairId?: string;
  detached?: boolean;
  canPair?: boolean;
}> = ({
  id,
  role,
  pairId,
  detached = false,
  canPair = false,
}) => {
  const nodes = useStore(
    useCallback(
      (state) =>
        Array.from(state.nodeLookup.values()).filter((node) => {
          if (node.id === id) return true;
          const nodeData = node.data as PairNodeData;
          return role === "fft"
            ? nodeData.waterfallOptions === true ||
                nodeData.analysisOptions === true
            : nodeData.fftOptions === true;
        }),
      [id, role],
    ),
    shallow,
  );
  const { setNodes } = useReactFlow();
  const fftNode = nodes.find(
    (node) =>
      node.id === id &&
      (node.data as PairNodeData).fftWaterfallPairId === pairId &&
      (node.data as PairNodeData).fftWaterfallPairRole === "fft",
  );
  const waterfallNode = pairId
    ? nodes.find(
        (node) =>
          (node.data as PairNodeData).fftWaterfallPairId === pairId &&
          (node.data as PairNodeData).fftWaterfallPairRole === "waterfall",
      )
    : undefined;

  // Saved templates and older workspaces can retain a waterfall position from
  // the FFT's detached height. Once the attached styles have rendered, keep the
  // waterfall flush with the FFT's actual React Flow box and at the same x.
  useEffect(() => {
    if (
      role !== "fft" ||
      detached ||
      !pairId ||
      !fftNode ||
      !waterfallNode
    ) {
      return;
    }

    const fftElement = document.querySelector<HTMLElement>(
      `.react-flow__node[data-id="${CSS.escape(id)}"]`,
    );
    if (!fftElement) return;

    const syncWaterfallPosition = () => {
      const height = fftElement.offsetHeight;
      if (height <= 0) return;
      setNodes((currentNodes) => {
        const currentFftNode = currentNodes.find((node) => node.id === id);
        const currentWaterfallNode = currentNodes.find(
          (node) =>
            (node.data as PairNodeData).fftWaterfallPairId === pairId &&
            (node.data as PairNodeData).fftWaterfallPairRole === "waterfall",
        );
        if (!currentFftNode || !currentWaterfallNode) return currentNodes;

        const x = currentFftNode.position.x;
        const y = currentFftNode.position.y + height;
        if (
          Math.abs(currentWaterfallNode.position.x - x) < 0.5 &&
          Math.abs(currentWaterfallNode.position.y - y) < 0.5
        ) {
          return currentNodes;
        }
        return currentNodes.map((node) =>
          node.id === currentWaterfallNode.id
            ? { ...node, position: { x, y } }
            : node,
        );
      });
    };

    syncWaterfallPosition();
    const observer = new ResizeObserver(syncWaterfallPosition);
    observer.observe(fftElement);
    return () => observer.disconnect();
  }, [
    detached,
    fftNode?.position.x,
    fftNode?.position.y,
    id,
    pairId,
    role,
    setNodes,
    waterfallNode?.position.x,
    waterfallNode?.position.y,
  ]);
  const hasMatchingPair = Boolean(
    pairId &&
      nodes.some(
        (node) =>
          node.id !== id &&
          (node.data as PairNodeData).fftWaterfallPairId === pairId &&
          (node.data as PairNodeData).fftWaterfallPairRole !== role,
      ),
  );
  const isCounterpart = (candidate: Node) => {
    const candidateData = candidate.data as PairNodeData;
    return role === "fft"
      ? candidateData.waterfallOptions === true ||
          candidateData.analysisOptions === true
      : candidateData.fftOptions === true;
  };
  const hasUnpairedCounterpart = nodes.some(
    (node) =>
      node.id !== id &&
      isCounterpart(node) &&
      (!(node.data as PairNodeData).fftWaterfallPairId ||
        isOrphanedPairNode(node, nodes)),
  );

  const togglePair = useCallback(() => {
    setNodes((currentNodes) => {
      if (!pairId || !hasMatchingPair) {
        const currentNode = currentNodes.find((node) => node.id === id);
        if (!currentNode) return currentNodes;
        const fftNode =
          role === "fft"
            ? currentNode
            : currentNodes
                .filter(
                  (node) =>
                    (node.data as PairNodeData).fftOptions === true &&
                    (!(node.data as PairNodeData).fftWaterfallPairId ||
                      isOrphanedPairNode(node, currentNodes)),
                )
                .sort((a, b) => {
                  const distance = (node: Node) =>
                    Math.abs(node.position.x - currentNode.position.x) +
                    Math.abs(node.position.y - currentNode.position.y);
                  return distance(a) - distance(b);
                })[0];
        const waterfallNode =
          role === "waterfall"
            ? currentNode
            : currentNodes
                .filter(
                  (node) =>
                    ((node.data as PairNodeData).waterfallOptions === true ||
                      (node.data as PairNodeData).analysisOptions === true) &&
                    (!(node.data as PairNodeData).fftWaterfallPairId ||
                      isOrphanedPairNode(node, currentNodes)),
                )
                .sort((a, b) => {
                  const distance = (node: Node) =>
                    Math.abs(node.position.x - currentNode.position.x) +
                    Math.abs(node.position.y - currentNode.position.y);
                  return distance(a) - distance(b);
                })[0];
        if (!fftNode || !waterfallNode) return currentNodes;

        const nextPairId = `fft-waterfall-${id}`;
        const fftHeight = getAttachedFftHeight(fftNode);
        return currentNodes.map((node) => {
          if (node.id === fftNode.id) {
            return {
              ...node,
              data: {
                ...node.data,
                fftWaterfallPairId: nextPairId,
                fftWaterfallPairRole: "fft",
                fftWaterfallDetached: false,
              },
            };
          }
          if (node.id === waterfallNode.id) {
            return {
              ...node,
              position: {
                x: fftNode.position.x,
                y: fftNode.position.y + fftHeight,
              },
              data: {
                ...node.data,
                fftWaterfallPairId: nextPairId,
                fftWaterfallPairRole: "waterfall",
                fftWaterfallDetached: false,
                fftWaterfallDetachedPosition: node.position,
              },
            };
          }
          return node;
        });
      }

      const fftNode = currentNodes.find(
        (node) =>
          (node.data as PairNodeData).fftWaterfallPairId === pairId &&
          (node.data as PairNodeData).fftWaterfallPairRole === "fft",
      );
      const waterfallNode = currentNodes.find(
        (node) =>
          (node.data as PairNodeData).fftWaterfallPairId === pairId &&
          (node.data as PairNodeData).fftWaterfallPairRole === "waterfall",
      );
      if (!fftNode || !waterfallNode) return currentNodes;

      if (detached) {
        const fftHeight = getAttachedFftHeight(fftNode);
        return currentNodes.map((node) => {
          if (node.id !== fftNode.id && node.id !== waterfallNode.id) {
            return node;
          }
          if (node.id === fftNode.id) {
            return { ...node, data: { ...node.data, fftWaterfallDetached: false } };
          }
          return {
            ...node,
            position: {
              x: fftNode.position.x,
              y: fftNode.position.y + fftHeight,
            },
            data: {
              ...node.data,
              fftWaterfallDetached: false,
              fftWaterfallDetachedPosition: waterfallNode.position,
            },
          };
        });
      }

      const waterfallData = waterfallNode.data as PairNodeData;
      const restorePosition = waterfallData.fftWaterfallDetachedPosition;
      return currentNodes.map((node) => {
        if (node.id === fftNode.id) {
          return { ...node, data: { ...node.data, fftWaterfallDetached: true } };
        }
        if (node.id === waterfallNode.id) {
          return {
            ...node,
            position: restorePosition ?? node.position,
            data: {
              ...node.data,
              fftWaterfallDetached: true,
              fftWaterfallDetachedPosition: undefined,
            },
          };
        }
        return node;
      });
    });
  }, [detached, hasMatchingPair, id, nodes, pairId, role, setNodes]);

  if (!hasMatchingPair && !hasUnpairedCounterpart && !canPair) return null;

  return (
    <PairButton
      $paired={Boolean(pairId) && !detached}
      type="button"
      className="nodrag nopan"
      aria-pressed={Boolean(pairId) && !detached}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation();
        togglePair();
      }}
    >
      {pairId && !detached
        ? "Detach"
        : role === "fft"
          ? "Attach Waterfall"
          : "Attach FFT"}
    </PairButton>
  );
};
