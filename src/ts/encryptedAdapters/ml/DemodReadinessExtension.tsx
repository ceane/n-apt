import React from "react";
import { RetryableMlFeature } from "@n-apt/shared/ui/RetryableMlFeature";
import { loadEncryptedMlModule } from "@n-apt/shared/ui/loadEncryptedMlModule";
import type { DemodReadinessNodeData } from "@n-apt/demodulation/hooks/useDemodReadinessPolicy";

interface DemodReadinessExtensionProps {
  id: string;
  data: DemodReadinessNodeData & { label?: string };
}

const loadDemodReadinessExtension = () =>
  loadEncryptedMlModule().then((module) => {
    const component = module.DemodReadinessExtension;
    if (typeof component !== "function") {
      throw new Error(
        "The encrypted reference capture extension is unavailable.",
      );
    }
    return {
      default: component as React.ComponentType<DemodReadinessExtensionProps>,
    };
  });

export const DemodReadinessExtension: React.FC<
  DemodReadinessExtensionProps
> = (props) => (
  <RetryableMlFeature
    label="Reference capture checks"
    fallbackMessage="Encrypted reference capture checks are unavailable."
    loader={loadDemodReadinessExtension}
    componentProps={props}
  />
);
