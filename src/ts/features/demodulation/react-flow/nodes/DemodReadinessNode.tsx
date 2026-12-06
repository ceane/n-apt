import React from "react";
import { AlertTriangle, Check, Play } from "lucide-react";
import { useEdges, useNodes } from "@xyflow/react";
import styled from "styled-components";
import { DemodReadinessExtension } from "@n-apt/encryptedAdapters/ml/DemodReadinessExtension";
import {
  useDemodReadinessPolicy,
  type DemodReadinessNodeData,
} from "@n-apt/demodulation/hooks/useDemodReadinessPolicy";

const ReadinessCard = styled.section`
  width: 100%;
  min-width: 320px;
  padding: 16px;
  border: 1px solid ${({ theme }) => theme.colors.border};
  border-radius: 14px;
  background: linear-gradient(
    145deg,
    ${({ theme }) => theme.colors.surface},
    ${({ theme }) => theme.colors.background}
  );
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.12);
`;

const ReadinessHeader = styled.div`
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 12px;
`;

const ReadinessIcon = styled.div<{ $warning: boolean }>`
  display: grid;
  width: 34px;
  height: 34px;
  place-items: center;
  border: 1px solid
    ${({ $warning, theme }) =>
      $warning ? "rgba(245, 158, 11, 0.35)" : `${theme.colors.primary}55`};
  border-radius: 10px;
  color: ${({ $warning, theme }) =>
    $warning ? "#f59e0b" : theme.colors.primary};
  background: ${({ $warning }) =>
    $warning ? "rgba(245, 158, 11, 0.1)" : "rgba(0, 212, 255, 0.08)"};
`;

const ReadinessTitle = styled.div`
  color: ${({ theme }) => theme.colors.textPrimary};
  font-size: 13px;
  font-weight: 750;
  letter-spacing: 0.02em;
`;

const ReadinessSubtitle = styled.div`
  margin-top: 3px;
  color: ${({ theme }) => theme.colors.textSecondary};
  font-size: 10px;
  line-height: 1.4;
`;

const StatusPanel = styled.div<{ $warning: boolean }>`
  padding: 11px 12px;
  border: 1px solid
    ${({ $warning }) =>
      $warning ? "rgba(245, 158, 11, 0.28)" : "rgba(34, 197, 94, 0.24)"};
  border-radius: 10px;
  background: ${({ $warning }) =>
    $warning ? "rgba(245, 158, 11, 0.07)" : "rgba(34, 197, 94, 0.06)"};
  color: ${({ theme }) => theme.colors.textPrimary};
  font-size: 11px;
  line-height: 1.5;
`;

const StatusHeading = styled.div`
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 7px;
  margin-bottom: 6px;
  font-weight: 700;
`;

const StatusPrimaryReason = styled.span`
  color: ${({ theme }) => theme.colors.textSecondary};
  font-size: 10px;
  font-weight: 500;
`;

const ReasonList = styled.ul`
  display: grid;
  gap: 4px;
  margin: 0;
  padding-left: 18px;
  color: ${({ theme }) => theme.colors.textSecondary};
`;

const ResumePrompt = styled.div`
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-top: 8px;
  padding: 9px 10px;
  border: 1px solid rgba(245, 158, 11, 0.24);
  border-radius: 8px;
  background: rgba(245, 158, 11, 0.06);
`;

const ResumeCopy = styled.span`
  color: ${({ theme }) => theme.colors.textSecondary};
  font-size: 10px;
  line-height: 1.45;
`;

const ResumeButton = styled.button`
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 30px;
  padding: 5px 11px;
  border: 1px solid ${({ theme }) => theme.colors.primary}66;
  border-radius: 6px;
  background: ${({ theme }) => theme.colors.primary}18;
  color: ${({ theme }) => theme.colors.primary};
  font: inherit;
  font-size: 10px;
  font-weight: 700;
  cursor: pointer;

  &:hover:not(:disabled) {
    background: ${({ theme }) => theme.colors.primary}2b;
  }

  &:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }
`;

interface DemodReadinessNodeProps {
  id?: string;
  data: DemodReadinessNodeData & { label?: string };
}

type FlowNode = {
  id: string;
  data?: Record<string, unknown>;
};

const hasReferenceCapturePath = (
  id: string,
  nodes: FlowNode[],
  edges: Array<{ source: string; target: string }>,
) => {
  const nodeById = new Map(nodes.map((node) => [node.id, node]));
  const inputs = edges
    .filter((edge) => edge.target === id)
    .map((edge) => nodeById.get(edge.source))
    .filter((node): node is FlowNode => Boolean(node));
  const stimulusOutputs = edges
    .filter((edge) => edge.source === id)
    .map((edge) => nodeById.get(edge.target))
    .filter(
      (node): node is FlowNode => Boolean(node?.data?.stimulusOptions),
    );
  const hasCaptureInput = inputs.some(
    (node) =>
      node.data?.channelNode ||
      node.data?.metadataNode ||
      node.data?.signalOptions,
  );
  const hasCaptureOutput = stimulusOutputs.some((stimulusNode) =>
    edges.some(
      (edge) =>
        edge.source === stimulusNode.id &&
        Boolean(nodeById.get(edge.target)?.data?.outputNode),
    ),
  );

  return hasCaptureInput && hasCaptureOutput;
};

export const DemodReadinessNode: React.FC<DemodReadinessNodeProps> = ({
  id,
  data,
}) => {
  const nodes = useNodes() as FlowNode[];
  const edges = useEdges();
  const { qualityStatus, sourcePaused, resumeTargetSourceId, resumeSource } =
    useDemodReadinessPolicy(data);
  const hasQualityWarning = qualityStatus.fit !== "ready";
  const isReferenceCaptureConnected = Boolean(
    id && hasReferenceCapturePath(id, nodes, edges),
  );

  return (
    <ReadinessCard aria-label={data.label ?? "Demodulation readiness"}>
      <ReadinessHeader>
        <ReadinessIcon $warning={hasQualityWarning}>
          {hasQualityWarning ? <AlertTriangle size={16} /> : <Check size={16} />}
        </ReadinessIcon>
        <div>
          <ReadinessTitle>
            {data.label ?? "Demodulation Readiness"}
          </ReadinessTitle>
          <ReadinessSubtitle>
            Automatic receiver setup and fresh-frame checks
          </ReadinessSubtitle>
        </div>
      </ReadinessHeader>

      <StatusPanel
        role={hasQualityWarning ? "alert" : "status"}
        data-testid="demod-quality-status"
        data-quality-fit={qualityStatus.fit}
        $warning={hasQualityWarning}
      >
        <StatusHeading>
          {hasQualityWarning ? (
            <AlertTriangle size={13} color="#f59e0b" />
          ) : (
            <Check size={13} color="#22c55e" />
          )}
          {hasQualityWarning
            ? "Demodulation setup needs attention"
            : "Demodulation requirements met"}
          {hasQualityWarning && qualityStatus.reasons[0] && (
            <StatusPrimaryReason data-testid="capture-setup-primary-reason">
              · {qualityStatus.reasons[0]}
            </StatusPrimaryReason>
          )}
        </StatusHeading>
        {hasQualityWarning && (
          <>
            {sourcePaused && (
              <ResumePrompt role="note">
                <ResumeCopy>
                  Acquisition is paused. Press Resume to receive fresh frames.
                </ResumeCopy>
                <ResumeButton
                  type="button"
                  onClick={resumeSource}
                  disabled={!resumeTargetSourceId}
                  aria-label="Resume signal acquisition"
                >
                  <Play size={12} fill="currentColor" />
                  Resume
                </ResumeButton>
              </ResumePrompt>
            )}
            <ReasonList>
              {qualityStatus.reasons.map((reason, index) => (
                <li key={`${reason}-${index}`}>{reason}</li>
              ))}
            </ReasonList>
          </>
        )}
      </StatusPanel>

      {id && isReferenceCaptureConnected && (
        <DemodReadinessExtension id={id} data={data} />
      )}
    </ReadinessCard>
  );
};
