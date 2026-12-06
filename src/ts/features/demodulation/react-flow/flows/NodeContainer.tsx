import React from "react";
import styled from "styled-components";

const NodeContainerWrapper = styled.div<{ $width?: string }>`
  background: ${({ theme }) => theme.colors.surface};
  border: 1px solid ${({ theme }) => theme.colors.border};
  border-radius: 12px;
  padding: ${({ theme }) => theme.spacing.lg};
  min-width: ${({ $width }) => $width || "280px"};
  font-family: ${({ theme }) => theme.typography.sans};
  box-shadow: none;
  transition:
    border-color 0.2s ease-in-out,
    background-color 0.2s ease-in-out;
  position: relative;
  overflow: visible;
  user-select: none;
  -webkit-user-select: none;

  input,
  textarea,
  select,
  [contenteditable="true"] {
    user-select: text;
    -webkit-user-select: text;
  }

  &:hover {
    border-color: ${({ theme }) => theme.colors.primary};
    box-shadow: none;
  }

  &.fft-waterfall-paired-top {
    padding: 8px 0 0;
    border-bottom: 0;
    border-bottom-left-radius: 0;
    border-bottom-right-radius: 0;

    > .react-flow__handle-bottom {
      opacity: 0;
      pointer-events: none;
    }
  }

  &.fft-waterfall-paired-bottom {
    padding: 0 0 8px;
    border-top: 0;
    border-top-left-radius: 0;
    border-top-right-radius: 0;

    > .react-flow__handle-top {
      opacity: 0;
      pointer-events: none;
    }
  }

  /* Cleanup as requested by user */
`;

interface NodeContainerProps {
  children: React.ReactNode;
  "data-nodeid"?: string;
  width?: string;
  className?: string;
}

export const NodeContainer: React.FC<NodeContainerProps> = ({
  children,
  width,
  ...props
}) => {
  return (
    <NodeContainerWrapper $width={width} {...props}>
      {children}
    </NodeContainerWrapper>
  );
};
