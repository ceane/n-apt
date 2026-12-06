import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";

jest.mock("@n-apt/shared/ui/loadEncryptedMlModule", () => ({
  loadEncryptedMlModule: jest.fn(() =>
    Promise.reject(new Error("The encrypted ML feature bundle is unavailable.")),
  ),
}));

import { DemodReadinessExtension } from "@n-apt/encryptedAdapters/ml/DemodReadinessExtension";

describe("encrypted reference capture extension", () => {
  let consoleError: jest.SpyInstance;

  beforeEach(() => {
    consoleError = jest.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    consoleError.mockRestore();
  });

  it("shows a retryable fallback when the protected extension cannot load", async () => {
    const { loadEncryptedMlModule } = jest.requireMock(
      "@n-apt/shared/ui/loadEncryptedMlModule",
    ) as { loadEncryptedMlModule: jest.Mock };
    loadEncryptedMlModule.mockClear();

    render(
      <DemodReadinessExtension
        id="demod-readiness"
        data={{ label: "Demod Readiness" }}
      />,
    );

    expect(
      await screen.findByRole("button", {
        name: "Retry Reference capture checks",
      }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("alert", {
        name: "Reference capture checks unavailable",
      }),
    ).toHaveTextContent(
      "The encrypted ML feature bundle could not be loaded. Update the app and try again.",
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Retry Reference capture checks" }),
    );
    await waitFor(() => expect(loadEncryptedMlModule).toHaveBeenCalledTimes(2));
  });
});
