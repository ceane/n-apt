import React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { IQPlaneNode } from "@n-apt/demodulation/react-flow/nodes/IQPlaneNode";
import { TestWrapper } from "./testUtils";

describe("IQPlaneNode", () => {
  beforeEach(() => {
    jest.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("renders against the active live frame runtime", () => {
    render(<IQPlaneNode />, { wrapper: TestWrapper });

    const node = screen.getByTestId("iq-plane-node");
    expect(node).toBeInTheDocument();
    expect(getComputedStyle(node).width).toBe("880px");
    expect(getComputedStyle(node).height).toBe("540px");
    expect(screen.getByText("SAMPLE RATE:")).toBeInTheDocument();
    expect(screen.getByText("SAMPLES:")).toBeInTheDocument();
    expect(
      screen.getByLabelText("Auto-scaled I/Q sample cloud on complex plane"),
    ).toBeInTheDocument();
    const signedRange = screen.getByLabelText(
      "I/Q signed range from minus 128 to plus 127",
    );
    expect(signedRange).toHaveTextContent("−128");
    expect(signedRange).toHaveTextContent("+127");
  });

  it("zooms the I/Q plot with wheel input and resets from its control", () => {
    render(<IQPlaneNode />, { wrapper: TestWrapper });

    expect(screen.getByTestId("iq-plane-zoom-readout")).toHaveTextContent(
      "PLANE ZOOM 1.0x",
    );
    fireEvent.wheel(
      screen.getByLabelText(
        "I/Q plot. Use the mouse wheel or visualizer slider to zoom.",
      ),
      { deltaY: -100 },
    );
    expect(screen.getByTestId("iq-plane-zoom-readout")).toHaveTextContent(
      "PLANE ZOOM 1.2x",
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Reset I/Q plane zoom" }),
    );
    expect(screen.getByTestId("iq-plane-zoom-readout")).toHaveTextContent(
      "PLANE ZOOM 1.0x",
    );
  });
});
