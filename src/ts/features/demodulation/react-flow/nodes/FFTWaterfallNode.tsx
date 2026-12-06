import React from "react";
import styled from "styled-components";
import { WATERFALL_ANALYSIS_NODE_WIDTH } from "@n-apt/demodulation/react-flow/nodes/waterfallLayout";

const StackedViews = styled.div`
  display: flex;
  flex-direction: column;
  align-items: stretch;
  width: ${WATERFALL_ANALYSIS_NODE_WIDTH}px;
  min-width: ${WATERFALL_ANALYSIS_NODE_WIDTH}px;
  gap: 0;

  > * {
    width: 100%;
  }
`;

const FFTView = React.lazy(() =>
  import("@n-apt/demodulation/react-flow/nodes/FFTNode").then((module) => ({
    default: module.FFTNode,
  })),
);
const WaterfallView = React.lazy(() =>
  import("@n-apt/demodulation/react-flow/nodes/WaterfallNode").then(
    (module) => ({ default: module.WaterfallNode }),
  ),
);

interface FFTWaterfallNodeProps {
  id: string;
  data: {
    label?: string;
    showDemodOverlay?: boolean;
    sourceRole?: "rx" | "tx";
    sourceBindingGroup?: string;
  };
}

export const FFTWaterfallNode: React.FC<FFTWaterfallNodeProps> = ({
  id,
  data,
}) => (
  <StackedViews>
    <FFTView
      id={`${id}-fft`}
      data={{
        label: "FFT",
        fftOptions: true,
        showDemodOverlay: data.showDemodOverlay,
        sourceRole: data.sourceRole,
        sourceBindingGroup: data.sourceBindingGroup,
      }}
    />
    <WaterfallView
      id={`${id}-waterfall`}
      data={{
        label: "Waterfall Analysis",
        waterfallOptions: true,
        analysisOptions: true,
        showMiniVfo: true,
        sourceRole: data.sourceRole,
        sourceBindingGroup: data.sourceBindingGroup,
      }}
    />
  </StackedViews>
);
