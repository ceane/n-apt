import React, { lazy, Suspense, useContext, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import styled, { keyframes } from "styled-components";
import { useLocation } from "react-router";
import { MainLayout, MainLayoutFullWidthSlotContext } from "@n-apt/app/MainLayout";
import { PreferencesSidebar } from "@n-apt/settings/sidebar/SettingsSidebar";
import { PREFERENCES_SECTIONS } from "@n-apt/settings/settingsSections";
import { ThemeSection } from "@n-apt/settings/sidebar/ThemeSection";
import { Row, Toggle, Tooltip } from "@n-apt/ui";
import { RowLabel, RowControl, RowContainer } from "@n-apt/ui/Row";
import { SettingSelect } from "@n-apt/ui/SidebarPrimitives";
import { useSettingsSectionScrollSpy } from "@n-apt/settings/hooks/useSettingsSectionScrollSpy";
import {
  useAppDispatch,
  useAppSelector,
  setFftFrameRate,
  setFftSize,
  setFftWindow,
  setGain,
  setPpm,
  setSampleRate,
  setSdrSettingsBundle,
  setTemporalResolution,
  setPowerScale,
  setTunerAGC,
  setRtlAGC,
  setMaxVizZoom,
  setVizZoomLimitMode,
  setMirrorIqBasebandBelowZero,
  setSmootherWaterfall,
  setWaterfallHistoryFill,
  sendSettings,
  selectActiveSourceDerivedState,
} from "@n-apt/redux";
import {
  FRONTEND_VISUALIZER_DEFAULTS,
  VISUALIZER_MAX_ZOOM_LIMITS,
  getVisualizerDefaultDbLimits,
} from "@n-apt/consts/visualizerControls";
import { formatFrequency } from "@n-apt/consts/sdr";
import {
  assertValidSampleRateHz,
  isRtlSdrDevice,
} from "@n-apt/app/infrastructure/io/sdrSampleRateGuards";
import type { TemporalResolution } from "@n-apt/math/temporalResolution";
import type { PowerScale } from "@n-apt/redux/slices/spectrumSlice";
import type { CaptureFileType } from "@n-apt/consts/schemas/websocket";
import {
  getBypassStartPage,
  setBypassStartPage,
} from "@n-apt/app/auth/bypassStartPage";
import {
  getSettingsDefaults,
  setCaptureDefaults,
  setSnapshotDefaults,
  type CaptureAcquisitionMode,
} from "@n-apt/settings/public/settingsDefaults";
import { getTemporalResolutionLabel } from "@n-apt/math/temporalResolution";
import {
  computeMaxFrameRate,
  clampFrameRateToLogicalMax,
  resolveSampleRateSpec,
  type SampleRateSpec,
} from "@n-apt/math/signals";
import {
  LinkCardGrid,
  LinkCardItemView,
  type LinkCardItem,
} from "@n-apt/ui/LinkCardGrid";
import {
  LINGO_AND_LEARN_LINK_CARD,
  LOG_OUT_LINK_CARD,
  MORE_ABOUT_N_APT_LINK_CARD,
  START_PAGE_LINK_CARD,
} from "@n-apt/app/navigationLinkCards";
import { ContactReveal } from "@n-apt/ui/ContactReveal";
import {
  Box,
  FileSignal,
  KeyRound,
  Monitor,
  SlidersHorizontal,
  Camera,
  Zap,
  Code2,
  Mail,
  FileText,
  PersonStanding,
  Shield,
  ScrollText,
} from "lucide-react";

const PageContent = styled.div`
  flex: 1;
  min-width: 0;
  padding: clamp(24px, 4vw, 56px);
  padding-bottom: clamp(12px, 2vw, 24px);
  background: ${(props) => props.theme.background};
  color: ${(props) => props.theme.textPrimary};
`;

const PageInner = styled.div`
  width: min(100%, 720px);
  margin: 0 auto;
  display: flex;
  flex-direction: column;
  gap: 28px;
`;

const PageTitle = styled.h1`
  margin: 0;
  font-family: ${(props) => props.theme.typography.sans};
  font-size: clamp(28px, 4vw, 40px);
  font-weight: 700;
  letter-spacing: -0.03em;
  color: ${(props) => props.theme.textPrimary};
`;

const PageSubtitle = styled.p`
  margin: -16px 0 0;
  font-family: ${(props) => props.theme.typography.sans};
  font-size: 14px;
  line-height: 1.6;
  color: ${(props) => props.theme.textSecondary};
`;

const SettingsSectionBlock = styled.section`
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 20px;
  border: 1px solid ${(props) => props.theme.border};
  border-radius: 14px;
  background: ${(props) => props.theme.surface};
  box-sizing: border-box;
`;

const SettingsRow = styled(Row)`
  padding-inline: 10px;

  ${(props) =>
    props.theme.mode === "light" &&
    `
    background: transparent;
    border: none;
    padding-block: 8px;
    `}

  ${RowLabel} {
    padding-left: 0;
  }

  ${RowControl} {
    padding-right: 0;
  }
`;

const MirrorSpectrumRow = styled(SettingsRow)`
  margin-block: 16px;
  padding-block: 20px;
`;

const SettingsThemeSection = styled(ThemeSection)`
  ${RowContainer} {
    ${(props) =>
      props.theme.mode === "light" &&
      `
      background: transparent;
      border: none;
      padding: 8px 0;
    `}

    ${RowLabel} {
      padding-left: 0;
    }

    ${RowControl} {
      padding-right: 0;
    }
  }
`;

const SectionTitle = styled.h2`
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 0 0 4px;
  font-family: ${(props) => props.theme.typography.sans};
  font-size: 17px;
  font-weight: 600;
  letter-spacing: -0.02em;
  color: ${(props) => props.theme.textPrimary};

  svg {
    width: 16px;
    height: 16px;
    color: ${(props) => props.theme.textSecondary};
    opacity: 0.6;
  }
`;

const ExtrasSectionTitle = styled.h2`
  width: 100%;
  margin: 0 0 24px;
  padding: 8px 0;
  color: ${(props) => props.theme.textPrimary};
  font-family: ${(props) => props.theme.typography.sans};
  font-size: clamp(28px, 4vw, 40px);
  font-weight: 700;
  letter-spacing: -0.03em;
  text-align: center;
`;

const SettingsSubsectionTitle = styled(SectionTitle)`
  margin-top: 36px;
`;

const DevicePill = styled.span`
  padding: 3px 8px;
  border-radius: 999px;
  background: ${(props) => props.theme.surfaceHover};
  color: ${(props) => props.theme.textSecondary};
  font-family: ${(props) => props.theme.typography.mono};
  font-size: 11px;
  font-weight: 500;
`;

const SettingLabel = styled.span`
  font-size: 13px;
  color: ${(props) => props.theme.textSecondary};
`;

const ReadOnlyValue = styled.span`
  font-family: ${(props) => props.theme.typography.mono};
  font-size: 12px;
  color: ${(props) => props.theme.textPrimary};
  text-align: right;
`;

const NumberInput = styled.input`
  width: 72px;
  background-color: transparent;
  border: 1px solid ${(props) => props.theme.borderHover};
  border-radius: 4px;
  color: ${(props) => props.theme.textPrimary};
  font-family: ${(props) => props.theme.typography.mono};
  font-size: 12px;
  padding: 3px 6px;

  &:focus {
    outline: none;
    border-color: ${(props) => props.theme.primary};
  }
`;

const ZoomLimitDetailRow = styled(SettingsRow)`
  width: calc(100% - 18px);
  margin-left: 18px;
  padding-block: 6px;
  border-left: 2px solid ${(props) => props.theme.borderHover};
  border-top-left-radius: 0;
  border-bottom-left-radius: 0;

  ${RowLabel} {
    flex: 0 0 auto;
    white-space: nowrap;
  }

  ${RowControl} {
    flex: 1 1 0;
  }
`;

const ZoomResolutionInline = styled.span`
  font-family: ${(props) => props.theme.typography.mono};
  font-size: 10px;
  color: ${(props) => props.theme.textPrimary};
  text-align: right;
  white-space: nowrap;
`;

const ZoomResolutionRow = styled.div`
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-left: 28px;
  width: calc(100% - 28px);
  padding-block: 4px;
  box-sizing: border-box;
`;

const ZoomResolutionLabel = styled.span`
  font-size: 10px;
  color: ${(props) => props.theme.textSecondary};
`;

const ZoomLimitControls = styled.div`
  display: flex;
  align-items: center;
  gap: 6px;
`;

const ZoomLimitInput = styled(NumberInput)`
  width: 100px;
`;

const FrameRateControl = styled.div`
  display: flex;
  align-items: center;
  gap: 6px;
`;

const FrameRateLimit = styled.span`
  font-family: ${(props) => props.theme.typography.mono};
  font-size: 11px;
  color: ${(props) => props.theme.textMuted};
  white-space: nowrap;
`;

const SectionGrid = styled.div`
  display: flex;
  flex-direction: column;
  gap: 4px;

  & > ${SettingsRow}:nth-child(odd) {
    background: ${(props) =>
      props.theme.mode === "light"
        ? "rgba(0, 0, 0, 0.04)"
        : props.theme.surfaceHover};
  }
`;

const PreferencesExtrasRoot = styled.footer`
  width: 100%;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  gap: 32px;
  margin-top: 0;
  padding: clamp(24px, 4vw, 56px);
  padding-top: clamp(12px, 2vw, 24px);
  background: ${(props) => props.theme.background};
  color: ${(props) => props.theme.textPrimary};
  border-top: 1px solid ${(props) => props.theme.border};
`;

const ExtrasTowerScene = lazy(() => import("@n-apt/three-d/ExtrasTowerScene"));

const towerBounce = keyframes`
  0%, 50%, 100% { transform: scale(1.08, 0.9); }
  25% { transform: translateY(-18px) rotate(-10deg) scale(0.94, 1.08); }
  75% { transform: translateY(-18px) rotate(10deg) scale(0.94, 1.08); }
`;

const ExtrasTowerGrid = styled(LinkCardGrid)`
  grid-template-columns: repeat(4, minmax(0, 1fr));

  & > [aria-hidden="true"] {
    grid-column: 4;
    grid-row: 1 / span 2;
  }

  @media (max-width: 1200px) {
    grid-template-columns: repeat(3, minmax(0, 1fr));

    & > [aria-hidden="true"] {
      grid-column: 3;
      grid-row: 1 / span 3;
    }
  }

  @media (max-width: 900px) {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }

  @media (max-width: 760px) {
    grid-template-columns: repeat(2, minmax(0, 1fr));

    & > [aria-hidden="true"] {
      grid-column: 1 / -1;
      grid-row: auto;
    }
  }

  @media (max-width: 560px) {
    grid-template-columns: minmax(0, 1fr);
  }
`;

const TowerDanceTrack = styled.div`
  position: sticky;
  top: 16px;
  align-self: start;
  height: 480px;
  min-width: 0;
  display: flex;
  justify-content: center;
  align-items: end;
  overflow: visible;

  @media (max-width: 640px) {
    position: static;
    top: auto;
    height: 360px;
  }

  @media (max-width: 760px) {
    position: static;
  }
`;

const TowerDancer = styled.div`
  width: min(100%, 320px);
  height: 400px;
  margin-bottom: 4px;
  transform-origin: center bottom;

  @media (prefers-reduced-motion: no-preference) {
    animation: ${towerBounce} 1.2s ease-in-out infinite;
  }
`;

const ExtrasTowerDance: React.FC = () => {
  const trackRef = useRef<HTMLDivElement>(null);
  const [isCellTower] = useState(() => Math.random() < 0.5);
  const [dancing, setDancing] = useState(false);

  useEffect(() => {
    const track = trackRef.current;
    if (!track || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(([entry]) => {
      setDancing(entry.isIntersecting);
    }, { threshold: 0.5 });
    observer.observe(track);
    return () => observer.disconnect();
  }, []);

  return (
    <TowerDanceTrack ref={trackRef} aria-hidden="true">
      {dancing && (
        <Suspense fallback={null}>
          <TowerDancer>
            <ExtrasTowerScene isCellTower={isCellTower} />
          </TowerDancer>
        </Suspense>
      )}
    </TowerDanceTrack>
  );
};

const Attribution = styled.div`
  font-size: 10px;
  color: ${(props) => props.theme.textMuted};
  line-height: 1.4;
  padding-bottom: 24px;
  border-bottom: 1px solid ${(props) => props.theme.border};
`;

const AttributionTitle = styled.div`
  font-size: 12px;
  font-weight: 600;
  color: ${(props) => props.theme.textSecondary};
  margin-bottom: 4px;
`;

const AttributionRow = styled.div`
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 4px;
`;

const AttributionSourceRow = styled(AttributionRow)`
  margin-top: 12px;
`;

const AttributionBadge = styled.span`
  font-size: 12px;
  color: ${(props) => props.theme.textSecondary};
`;

const AttributionLink = styled.a`
  color: ${(props) => props.theme.primary};
  text-decoration: none;
`;

const AttributionDetail = styled.div`
  font-size: 9px;
  color: ${(props) => props.theme.metadataLabel};
`;

const AttributionAuthorList = styled.ul`
  display: grid;
  gap: 3px;
  margin: 6px 0 0;
  padding: 0;
  color: ${(props) => props.theme.metadataLabel};
  font-size: 9px;
  list-style: none;
`;

const AttributionAuthor = styled.li`
  display: grid;
  grid-template-columns: minmax(132px, 0.35fr) 1fr;
  gap: 8px;
  line-height: 1.4;
`;

const AttributionAuthorName = styled.span`
  color: ${(props) => props.theme.textSecondary};
  font-weight: 600;
`;

const FFT_WINDOW_OPTIONS = [
  "Rectangular",
  "Nuttall",
  "Hamming",
  "Hanning",
  "Blackman",
] as const;

const TEMPORAL_RESOLUTIONS: TemporalResolution[] = [
  "slow",
  "reduced",
  "lossless",
];

const POWER_SCALES: PowerScale[] = ["dB", "dBm"];

const CAPTURE_FILE_TYPES: CaptureFileType[] = [".napt", ".iq", ".wav"];

const CAPTURE_ACQUISITION_MODES: Array<{
  value: CaptureAcquisitionMode;
  label: string;
}> = [
  { value: "whole_sample", label: "Whole Sample" },
  { value: "stepwise", label: "Stepwise" },
  { value: "interleaved", label: "Interleaved (TDMS)" },
];

const SNAPSHOT_FORMATS = ["png", "svg", "animated-svg"] as const;

const SNAPSHOT_ASPECT_RATIOS = [
  "default",
  "4:3",
  "16:10",
  "16:9",
  "19.5:9",
] as const;

const ThemeSettingsSection: React.FC = () => {
  return (
    <SettingsSectionBlock data-settings-section="theme">
      <SectionTitle>
        <Monitor size={16} aria-hidden="true" />
        Theme
        <Tooltip
          title="Theme"
          content="Choose the app appearance and colors used for the spectrum and waterfall."
        />
      </SectionTitle>
      <p
        style={{
          margin: 0,
          fontSize: 13,
          lineHeight: 1.5,
          color: "inherit",
        }}
      >
        These apply everywhere in the app.
      </p>
      <SettingsThemeSection hideHeader />
    </SettingsSectionBlock>
  );
};

const SdrSettingsSection: React.FC = () => {
  const dispatch = useAppDispatch();
  const state = useAppSelector((s) => s.spectrum);
  const mirrorIqBasebandBelowZero = useAppSelector(
    (s) => s.settings.mirrorIqBasebandBelowZero,
  );
  const signalsDefaults = useAppSelector((s) => s.websocket.signalsDefaults);
  const activeSourceDerived = useAppSelector(selectActiveSourceDerivedState);
  const fftSampleRateHz =
    Number.isFinite(state.sampleRateHz) && state.sampleRateHz > 0
      ? state.sampleRateHz
      : 0;
  const activeFftSize =
    Number.isFinite(state.fftSize) && state.fftSize > 0 ? state.fftSize : 0;
  const fftFrequencyResolutionHz =
    fftSampleRateHz > 0 && activeFftSize > 0
      ? fftSampleRateHz / activeFftSize
      : 0;
  const backendPpm =
    isRtlSdrDevice({
      deviceKind: activeSourceDerived.deviceProfile?.kind,
      backend: activeSourceDerived.backend,
      deviceName: activeSourceDerived.deviceName,
      isRtlSdr: activeSourceDerived.deviceProfile?.is_rtl_sdr,
    }) && !state.useAppPpmCorrection
      ? state.ppm
      : 0;
  const [frameRateInput, setFrameRateInput] = useState(
    String(state.fftFrameRate),
  );
  const [frontendMaxFrameRate, setFrontendMaxFrameRate] = useState<number>(
    FRONTEND_VISUALIZER_DEFAULTS.maxFrameRate,
  );
  const [isEditingFrameRate, setIsEditingFrameRate] = useState(false);

  const deviceSampleRateOptions = useMemo(
    () =>
      Array.from(
        new Set(
          (activeSourceDerived.sampleRateOptions ?? []).filter(
            (rate) => Number.isFinite(rate) && rate > 0,
          ),
        ),
      ).sort((a, b) => a - b),
    [activeSourceDerived.sampleRateOptions],
  );

  // Derive the default sample rate list from signals.yaml (the same source the
  // live view uses) when the backend has not advertised per-device options yet.
  const signalsDerivedSampleRateOptions = useMemo(() => {
    const globalDefault = signalsDefaults?.sample_rate;
    const deviceKind = activeSourceDerived.deviceProfile?.kind;
    const deviceConfig = deviceKind
      ? signalsDefaults?.devices?.[deviceKind]
      : undefined;
    const spec = deviceConfig?.sample_rate as SampleRateSpec | undefined;

    if (spec !== undefined) {
      const floorSampleRate =
        typeof signalsDefaults?.min_receive_sample_rate === "number"
          ? signalsDefaults.min_receive_sample_rate
          : globalDefault;
      const maxSampleRate =
        typeof deviceConfig?.max_sample_rate === "number"
          ? deviceConfig.max_sample_rate
          : globalDefault;
      const resolved = resolveSampleRateSpec(
        spec,
        null,
        floorSampleRate ?? 3_200_000,
        maxSampleRate ?? 3_200_000,
      );
      if (resolved.options.length > 0) {
        return Array.from(new Set(resolved.options))
          .filter((rate) => Number.isFinite(rate) && rate > 0)
          .sort((a, b) => a - b);
      }
    }

    if (typeof globalDefault === "number" && Number.isFinite(globalDefault)) {
      return [globalDefault];
    }
    return [];
  }, [
    activeSourceDerived.deviceProfile?.kind,
    signalsDefaults?.sample_rate,
    signalsDefaults?.min_receive_sample_rate,
    signalsDefaults?.devices,
  ]);

  const sampleRateOptions =
    deviceSampleRateOptions.length > 0
      ? deviceSampleRateOptions
      : signalsDerivedSampleRateOptions.length > 0
        ? signalsDerivedSampleRateOptions
        : Array.from(
            new Set(
              [state.sampleRateHz, 3_200_000].filter(
                (rate) => Number.isFinite(rate) && rate > 0,
              ),
            ),
          ).sort((a, b) => a - b);
  const sampleRateValue = sampleRateOptions.includes(state.sampleRateHz)
    ? state.sampleRateHz
    : (sampleRateOptions[0] ?? state.sampleRateHz);
  const configuredFftSizeOptions = activeSourceDerived.fftSizeOptions ?? [];
  const fftSizeOptions = useMemo(
    () =>
      Array.from(
        new Set(
          (configuredFftSizeOptions.length > 0
            ? configuredFftSizeOptions
            : [state.fftSize]
          ).filter((size) => Number.isFinite(size) && size > 0),
        ),
      ).sort((a, b) => a - b),
    [configuredFftSizeOptions, state.fftSize],
  );
  const activeDeviceName =
    activeSourceDerived.deviceName &&
    !activeSourceDerived.backend?.toLowerCase().includes("mock")
      ? activeSourceDerived.deviceName
      : "Default";
  const logicalMaxFrameRate = computeMaxFrameRate(
    sampleRateValue,
    state.fftSize,
    frontendMaxFrameRate,
  );
  useEffect(() => {
    if (!isEditingFrameRate) {
      setFrameRateInput(String(state.fftFrameRate));
    }
  }, [isEditingFrameRate, state.fftFrameRate]);
  const commitFrameRate = (rawValue: string) => {
    setFrameRateInput(rawValue);
    if (rawValue === "") return;
    const frameRate = Math.max(
      1,
      Math.min(logicalMaxFrameRate, Math.floor(Number(rawValue) || 1)),
    );
    dispatch(setFftFrameRate(frameRate));
    dispatch(setSdrSettingsBundle({ fftFrameRate: frameRate }));
    dispatch(
      sendSettings({
        fftSize: state.fftSize,
        fftWindow: state.fftWindow,
        frameRate,
        sampleRate: state.sampleRateHz,
        gain: state.gain,
        ppm: backendPpm,
        tunerAGC: state.tunerAGC,
        rtlAGC: state.rtlAGC,
      }),
    );
  };
  const commitFftSize = (fftSize: number) => {
    const logicalMaxFrameRate = computeMaxFrameRate(
      sampleRateValue,
      fftSize,
      frontendMaxFrameRate,
    );
    const frameRate = clampFrameRateToLogicalMax(
      state.fftFrameRate,
      logicalMaxFrameRate,
    );
    dispatch(setFftSize(fftSize));
    dispatch(setFftFrameRate(frameRate));
    dispatch(setSdrSettingsBundle({ fftSize, fftFrameRate: frameRate }));
    setFrameRateInput(String(frameRate));
    dispatch(
      sendSettings({
        fftSize,
        fftWindow: state.fftWindow,
        frameRate,
        sampleRate: state.sampleRateHz,
        gain: state.gain,
        ppm: backendPpm,
        tunerAGC: state.tunerAGC,
        rtlAGC: state.rtlAGC,
      }),
    );
  };

  return (
    <SettingsSectionBlock data-settings-section="sdr">
      <SectionTitle>
        <SlidersHorizontal size={16} aria-hidden="true" />
        SDR Settings
        <DevicePill aria-hidden="true">{activeDeviceName}</DevicePill>
      </SectionTitle>
      <SectionGrid>
        <SettingsRow label={<SettingLabel>Sample Rate</SettingLabel>}>
          <SettingSelect
            aria-label="Sample Rate"
            value={sampleRateValue}
            onChange={(e) => {
              // An empty option list yields Number("") === 0 here; fail at the
              // producer instead of dispatching a rate the reducer must drop.
              const value = assertValidSampleRateHz(
                Number(e.target.value),
                "the SDR settings form",
              );
              dispatch(setSampleRate(value));
              dispatch(setSdrSettingsBundle({ sampleRateHz: value }));
              dispatch(
                sendSettings({
                  fftSize: state.fftSize,
                  fftWindow: state.fftWindow,
                  frameRate: state.fftFrameRate,
                  sampleRate: value,
                  gain: state.gain,
                  ppm: backendPpm,
                  tunerAGC: state.tunerAGC,
                  rtlAGC: state.rtlAGC,
                }),
              );
            }}
          >
            {sampleRateOptions.map((rate) => (
              <option key={`sample-rate-${rate}`} value={rate}>
                {formatFrequency(rate, {
                  precisionMHz: 3,
                  trimTrailingZeros: true,
                })}
              </option>
            ))}
          </SettingSelect>
        </SettingsRow>

        <SettingsRow label={<SettingLabel>FFT Size</SettingLabel>}>
          <SettingSelect
            aria-label="FFT Size"
            value={state.fftSize}
            onChange={(e) => {
              commitFftSize(Number(e.target.value));
            }}
          >
            {fftSizeOptions.map((size) => (
              <option key={size} value={size}>
                {size.toLocaleString("en-US")}
              </option>
            ))}
          </SettingSelect>
        </SettingsRow>

        <SettingsRow label={<SettingLabel>FFT Window</SettingLabel>}>
          <SettingSelect
            aria-label="FFT Window"
            value={state.fftWindow}
            onChange={(e) => dispatch(setFftWindow(e.target.value))}
          >
            {FFT_WINDOW_OPTIONS.map((windowName) => (
              <option key={windowName} value={windowName}>
                {windowName}
              </option>
            ))}
          </SettingSelect>
        </SettingsRow>

        <SettingsRow label={<SettingLabel>Frame Rate (logical)</SettingLabel>}>
          <FrameRateControl>
            <NumberInput
              aria-label="Frame Rate (logical)"
              type="number"
              min={1}
              max={logicalMaxFrameRate}
              value={frameRateInput}
              onFocus={() => setIsEditingFrameRate(true)}
              onBlur={() => setIsEditingFrameRate(false)}
              onChange={(event) => commitFrameRate(event.target.value)}
            />
            <FrameRateLimit>Max {logicalMaxFrameRate} fps</FrameRateLimit>
          </FrameRateControl>
        </SettingsRow>

        <SettingsRow label={<SettingLabel>Gain (dB)</SettingLabel>}>
          <NumberInput
            aria-label="Gain"
            type="number"
            step={1}
            value={state.gain}
            onChange={(e) => {
              const value = Number(e.target.value);
              if (Number.isFinite(value)) dispatch(setGain(value));
            }}
          />
        </SettingsRow>

        <SettingsRow label={<SettingLabel>PPM</SettingLabel>}>
          <NumberInput
            type="number"
            step={1}
            value={state.ppm}
            onChange={(e) => {
              const value = Number(e.target.value);
              if (Number.isFinite(value)) dispatch(setPpm(value));
            }}
          />
        </SettingsRow>

        <SettingsRow label={<SettingLabel>Tuner AGC</SettingLabel>}>
          <Toggle
            $active={state.tunerAGC}
            onClick={() => dispatch(setTunerAGC(!state.tunerAGC))}
          />
        </SettingsRow>

        <SettingsRow label={<SettingLabel>RTL AGC</SettingLabel>}>
          <Toggle
            $active={state.rtlAGC}
            onClick={() => dispatch(setRtlAGC(!state.rtlAGC))}
          />
        </SettingsRow>

        <SettingsRow label={<SettingLabel>Temporal Resolution</SettingLabel>}>
          <SettingSelect
            value={state.displayTemporalResolution}
            onChange={(e) =>
              dispatch(
                setTemporalResolution(e.target.value as TemporalResolution),
              )
            }
          >
            {TEMPORAL_RESOLUTIONS.map((resolution) => (
              <option key={resolution} value={resolution}>
                {getTemporalResolutionLabel(resolution)}
              </option>
            ))}
          </SettingSelect>
        </SettingsRow>

        <SettingsRow label={<SettingLabel>Power Scale</SettingLabel>}>
          <SettingSelect
            value={state.powerScale}
            onChange={(e) =>
              dispatch(setPowerScale(e.target.value as PowerScale))
            }
          >
            {POWER_SCALES.map((scale) => (
              <option key={scale} value={scale}>
                {scale === "dB" ? "dB (relative)" : "dBm (approximate)"}
              </option>
            ))}
          </SettingSelect>
        </SettingsRow>

        <MirrorSpectrumRow
          label={<SettingLabel>Mirror spectrum below 0Hz</SettingLabel>}
        >
          <Toggle
            aria-label="Mirror spectrum below 0Hz"
            $active={mirrorIqBasebandBelowZero}
            onClick={() => {
              const nextValue = !mirrorIqBasebandBelowZero;
              dispatch(setMirrorIqBasebandBelowZero(nextValue));
              // The mirror axis is part of the shared device presentation
              // contract so a second client cannot silently render the same
              // stream on the opposite signed axis.
              dispatch(
                sendSettings({ mirrorSpectrumBelowZero: nextValue }),
              );
            }}
          />
        </MirrorSpectrumRow>
      </SectionGrid>

      <SettingsSubsectionTitle>
        Signals.yaml defaults (read-only)
      </SettingsSubsectionTitle>
      <SectionGrid>
        <SettingsRow label={<SettingLabel>Sample Rate</SettingLabel>}>
          <ReadOnlyValue>
            {signalsDefaults
              ? formatFrequency(signalsDefaults.sample_rate, {
                  precisionMHz: 3,
                  trimTrailingZeros: true,
                })
              : "Waiting for backend"}
          </ReadOnlyValue>
        </SettingsRow>
        <SettingsRow label={<SettingLabel>Center Frequency</SettingLabel>}>
          <ReadOnlyValue>
            {signalsDefaults
              ? formatFrequency(signalsDefaults.center_frequency, {
                  precisionMHz: 3,
                  trimTrailingZeros: true,
                })
              : "Waiting for backend"}
          </ReadOnlyValue>
        </SettingsRow>
        <SettingsRow label={<SettingLabel>Gain / PPM</SettingLabel>}>
          <ReadOnlyValue>
            {signalsDefaults
              ? `${signalsDefaults.gain.tuner_gain} dB / ${signalsDefaults.ppm}`
              : "Waiting for backend"}
          </ReadOnlyValue>
        </SettingsRow>
        <SettingsRow label={<SettingLabel>FFT / Display</SettingLabel>}>
          <ReadOnlyValue>
            {signalsDefaults
              ? `${signalsDefaults.fft?.default_size ?? "—"} / ${signalsDefaults.display?.min_db ?? "—"}..${signalsDefaults.display?.max_db ?? "—"} dB`
              : "Waiting for backend"}
          </ReadOnlyValue>
        </SettingsRow>
        <SettingsRow label={<SettingLabel>Maximum frame rate</SettingLabel>}>
          <ReadOnlyValue>
            {signalsDefaults
              ? `${signalsDefaults.fft?.max_frame_rate ?? "—"} fps`
              : "Waiting for backend"}
          </ReadOnlyValue>
        </SettingsRow>
      </SectionGrid>

      <SettingsSubsectionTitle>Visualizer Side Controls</SettingsSubsectionTitle>
      <SectionGrid>
        <SettingsRow label={<SettingLabel>Starting dB range</SettingLabel>}>
          <ReadOnlyValue>
            {(() => {
              const limits = getVisualizerDefaultDbLimits("dB");
              return `${limits.min}..${limits.max} dB`;
            })()}
          </ReadOnlyValue>
        </SettingsRow>
        <SettingsRow label={<SettingLabel>Starting zoom</SettingLabel>}>
          <ReadOnlyValue>{FRONTEND_VISUALIZER_DEFAULTS.zoom}x</ReadOnlyValue>
        </SettingsRow>
        <SettingsRow label={<SettingLabel>Zoom limit</SettingLabel>}>
          <SettingSelect
            aria-label="Zoom limit mode"
            value={state.vizZoomLimitMode}
            onChange={(event) =>
              dispatch(
                setVizZoomLimitMode(
                  event.target.value as "fft-bin" | "arbitrary",
                ),
              )
            }
          >
            <option value="fft-bin">Lowest (FFT bin)</option>
            <option value="arbitrary">Arbitrary (limited by FFT bin)</option>
          </SettingSelect>
        </SettingsRow>
        {state.vizZoomLimitMode === "arbitrary" && (
          <ZoomLimitDetailRow label={<SettingLabel>Maximum zoom</SettingLabel>}>
            <ZoomLimitControls>
              <ZoomLimitInput
                aria-label="Maximum zoom"
                type="number"
                min={VISUALIZER_MAX_ZOOM_LIMITS.min}
                max={VISUALIZER_MAX_ZOOM_LIMITS.max}
                step={VISUALIZER_MAX_ZOOM_LIMITS.step}
                value={state.maxVizZoom}
                onChange={(event) => {
                  const value = Number(event.target.value);
                  if (Number.isFinite(value)) dispatch(setMaxVizZoom(value));
                }}
              />
              <span aria-hidden="true">×</span>
            </ZoomLimitControls>
          </ZoomLimitDetailRow>
        )}
        <ZoomResolutionRow>
          <ZoomResolutionLabel>Maximum frequency resolution</ZoomResolutionLabel>
          <ZoomResolutionInline>
            {fftFrequencyResolutionHz > 0 && fftSampleRateHz > 0
              ? `${formatFrequency(fftFrequencyResolutionHz, {
                  precisionKHz: 2,
                  precisionMHz: 2,
                  trimTrailingZeros: true,
                })} @ ${formatFrequency(fftSampleRateHz, {
                  precisionMHz: 3,
                  trimTrailingZeros: true,
                })} / ${activeFftSize.toLocaleString()}`
              : "Waiting for sample rate / FFT size"}
          </ZoomResolutionInline>
        </ZoomResolutionRow>
        <SettingsRow label={<SettingLabel>Maximum frame rate</SettingLabel>}>
          <NumberInput
            aria-label="Frontend maximum frame rate"
            type="number"
            min={1}
            max={FRONTEND_VISUALIZER_DEFAULTS.maxFrameRate}
            value={frontendMaxFrameRate}
            onChange={(event) => {
              const value = Number(event.target.value);
              if (Number.isFinite(value) && value >= 1) {
                const nextMaxFrameRate = Math.min(
                  Math.floor(value),
                  FRONTEND_VISUALIZER_DEFAULTS.maxFrameRate,
                );
                setFrontendMaxFrameRate(nextMaxFrameRate);
                dispatch(
                  sendSettings({
                    maxFrameRate: nextMaxFrameRate,
                  }),
                );
              }
            }}
          />
        </SettingsRow>
      </SectionGrid>
    </SettingsSectionBlock>
  );
};

const LoginSettingsSection: React.FC = () => {
  const [bypass, setBypass] = useState(getBypassStartPage());

  const handleChange = (next: boolean) => {
    setBypass(next);
    setBypassStartPage(next);
  };

  return (
    <SettingsSectionBlock data-settings-section="login">
      <SectionTitle>
        <KeyRound size={16} aria-hidden="true" />
        Login
      </SectionTitle>
      <SettingsRow
        label={<SettingLabel>Bypass after logging in</SettingLabel>}
        tooltip="Skip the start page and land directly in the app after signing in."
      >
        <Toggle
          aria-label="Bypass after logging in"
          $active={bypass}
          onClick={() => handleChange(!bypass)}
        />
      </SettingsRow>
    </SettingsSectionBlock>
  );
};

const IqCaptureSettingsSection: React.FC = () => {
  const [capture, setCapture] = useState(() => getSettingsDefaults().capture);

  const update = (partial: Partial<typeof capture>) => {
    const next = { ...capture, ...partial };
    setCapture(next);
    setCaptureDefaults(partial);
  };

  return (
    <SettingsSectionBlock data-settings-section="iq-capture">
      <SectionTitle>
        <FileSignal size={16} aria-hidden="true" />
        I/Q Capture Settings
      </SectionTitle>
      <SectionGrid>
        <SettingsRow label={<SettingLabel>Default duration mode</SettingLabel>}>
          <SettingSelect
            aria-label="Default duration mode"
            value={capture.captureDurationMode}
            onChange={(e) =>
              update({
                captureDurationMode: e.target.value as "timed" | "manual",
              })
            }
          >
            <option value="timed">Timed</option>
            <option value="manual">Manual</option>
          </SettingSelect>
        </SettingsRow>

        <SettingsRow label={<SettingLabel>Default duration (s)</SettingLabel>}>
          <NumberInput
            type="number"
            min={1}
            value={capture.captureDurationS}
            onChange={(e) =>
              update({ captureDurationS: Math.max(1, Number(e.target.value)) })
            }
          />
        </SettingsRow>

        <SettingsRow label={<SettingLabel>File type</SettingLabel>}>
          <SettingSelect
            value={capture.captureFileType}
            onChange={(e) =>
              update({ captureFileType: e.target.value as CaptureFileType })
            }
          >
            {CAPTURE_FILE_TYPES.map((type) => (
              <option key={type} value={type}>
                {type}
              </option>
            ))}
          </SettingSelect>
        </SettingsRow>

        <SettingsRow label={<SettingLabel>Acquisition mode</SettingLabel>}>
          <SettingSelect
            value={capture.acquisitionMode}
            onChange={(e) =>
              update({
                acquisitionMode: e.target.value as CaptureAcquisitionMode,
              })
            }
          >
            {CAPTURE_ACQUISITION_MODES.map((mode) => (
              <option key={mode.value} value={mode.value}>
                {mode.label}
              </option>
            ))}
          </SettingSelect>
        </SettingsRow>

        <SettingsRow
          label={<SettingLabel>Encrypted (AES-256-GCM)</SettingLabel>}
        >
          <Toggle
            $active={capture.captureEncrypted}
            onClick={() =>
              update({ captureEncrypted: !capture.captureEncrypted })
            }
          />
        </SettingsRow>

        <SettingsRow
          label={<SettingLabel>Playback after capture</SettingLabel>}
        >
          <Toggle
            $active={capture.capturePlayback}
            onClick={() =>
              update({ capturePlayback: !capture.capturePlayback })
            }
          />
        </SettingsRow>

        <SettingsRow label={<SettingLabel>Geolocation</SettingLabel>}>
          <Toggle
            $active={capture.captureGeolocation}
            onClick={() =>
              update({ captureGeolocation: !capture.captureGeolocation })
            }
          />
        </SettingsRow>
      </SectionGrid>
    </SettingsSectionBlock>
  );
};

const SnapshotSettingsSection: React.FC = () => {
  const [snapshot, setSnapshot] = useState(
    () => getSettingsDefaults().snapshot,
  );

  const update = (partial: Partial<typeof snapshot>) => {
    const next = { ...snapshot, ...partial };
    setSnapshot(next);
    setSnapshotDefaults(partial);
  };

  return (
    <SettingsSectionBlock data-settings-section="snapshot">
      <SectionTitle>
        <Camera size={16} aria-hidden="true" />
        Snapshot &amp; Fast Snapshot
      </SectionTitle>
      <SectionGrid>
        <SettingsRow
          label={<SettingLabel>Whole channel (default)</SettingLabel>}
        >
          <Toggle
            $active={snapshot.snapshotWhole}
            onClick={() => update({ snapshotWhole: !snapshot.snapshotWhole })}
          />
        </SettingsRow>

        <SettingsRow label={<SettingLabel>Include waterfall</SettingLabel>}>
          <Toggle
            $active={snapshot.snapshotShowWaterfall}
            onClick={() =>
              update({ snapshotShowWaterfall: !snapshot.snapshotShowWaterfall })
            }
          />
        </SettingsRow>

        <SettingsRow label={<SettingLabel>Include stats</SettingLabel>}>
          <Toggle
            $active={snapshot.snapshotShowStats}
            onClick={() =>
              update({ snapshotShowStats: !snapshot.snapshotShowStats })
            }
          />
        </SettingsRow>

        <SettingsRow label={<SettingLabel>Use theme colors</SettingLabel>}>
          <Toggle
            $active={snapshot.snapshotUseThemeColors}
            onClick={() =>
              update({
                snapshotUseThemeColors: !snapshot.snapshotUseThemeColors,
              })
            }
          />
        </SettingsRow>

        <SettingsRow label={<SettingLabel>Include geolocation</SettingLabel>}>
          <Toggle
            $active={snapshot.snapshotShowGeolocation}
            onClick={() =>
              update({
                snapshotShowGeolocation: !snapshot.snapshotShowGeolocation,
              })
            }
          />
        </SettingsRow>

        <SettingsRow label={<SettingLabel>Aspect ratio</SettingLabel>}>
          <SettingSelect
            value={snapshot.snapshotAspectRatio}
            onChange={(e) =>
              update({
                snapshotAspectRatio: e.target
                  .value as typeof snapshot.snapshotAspectRatio,
              })
            }
          >
            {SNAPSHOT_ASPECT_RATIOS.map((ratio) => (
              <option key={ratio} value={ratio}>
                {ratio === "default" ? "Default" : ratio}
              </option>
            ))}
          </SettingSelect>
        </SettingsRow>

        <SettingsRow label={<SettingLabel>Format</SettingLabel>}>
          <SettingSelect
            value={snapshot.snapshotFormat}
            onChange={(e) =>
              update({
                snapshotFormat: e.target
                  .value as typeof snapshot.snapshotFormat,
              })
            }
          >
            {SNAPSHOT_FORMATS.map((format) => (
              <option key={format} value={format}>
                {format === "png"
                  ? "PNG"
                  : format === "svg"
                    ? "SVG"
                    : "Animated SVG (1s)"}
              </option>
            ))}
          </SettingSelect>
        </SettingsRow>

        <SettingsRow
          label={<SettingLabel>Fast Snapshot: include stats</SettingLabel>}
        >
          <Toggle
            aria-label="Fast Snapshot: include stats"
            $active={snapshot.fastSnapshotShowStats}
            onClick={() =>
              update({
                fastSnapshotShowStats: !snapshot.fastSnapshotShowStats,
              })
            }
          />
        </SettingsRow>
      </SectionGrid>
    </SettingsSectionBlock>
  );
};

const FOOTER_LINK_CARDS: LinkCardItem[] = [
  START_PAGE_LINK_CARD,
  LINGO_AND_LEARN_LINK_CARD,
  {
    title: "Diagnostics / Anti-Aliasing",
    description: "Test Stepwise and Interleaved (TDMS) I/Q capture stitching.",
    Icon: Zap,
    to: "/diagnostics/anti-aliasing",
  },
  {
    title: "View on GitHub",
    description: "Browse the N-APT source repository.",
    Icon: Code2,
    href: "https://github.com/ceane/n-apt",
  },
  {
    ...MORE_ABOUT_N_APT_LINK_CARD,
  },
  {
    title: "3D Human Model",
    description:
      "Explore an interactive anatomical model and its signal-mapping tools.",
    Icon: PersonStanding,
    to: "/3d-model",
  },
  {
    title: "See hardware gallery",
    description:
      "Browse 3D models and gallery views of related hardware like SDRs and antennas.",
    Icon: Box,
    to: "/3d-model-gallery",
  },
  {
    title: "Terms and Conditions",
    description: "Read the Terms of Use and license summary for N-APT.",
    Icon: FileText,
    to: "/terms",
  },
  {
    title: "Privacy Policy",
    description: "See how the app handles authentication, sessions, and data.",
    Icon: Shield,
    to: "/privacy",
  },
  {
    title: "License",
    description: "N-APT's open source license.",
    Icon: ScrollText,
    to: "/license",
  },
  {
    title: "Contact",
    description: "Press and hold to reveal the contact email.",
    Icon: Mail,
    footer: <ContactReveal />,
  },
  LOG_OUT_LINK_CARD,
];

const WaterfallSettingsSection: React.FC = () => {
  const dispatch = useAppDispatch();
  const smoother = useAppSelector((s) => s.settings.smootherWaterfall);
  const historyFill = useAppSelector((s) => s.settings.waterfallHistoryFill);

  return (
    <SettingsSectionBlock data-settings-section="waterfall">
      <SectionTitle>
        Waterfall
        <Tooltip
          title="Waterfall"
          content="Smoother waterfall trades rendering quality for performance. Accretive draws the cropped buffer, while Immutable preserves full-width history for later pan and zoom."
        />
      </SectionTitle>
      <SectionGrid>
        <div>
          <SettingsRow label={<SettingLabel>Smoother waterfall</SettingLabel>}>
            <Toggle
              aria-label="Smoother waterfall"
              $active={smoother}
              onClick={() => dispatch(setSmootherWaterfall(!smoother))}
            />
          </SettingsRow>
          <p role="status" style={{
            margin: "4px 10px 12px",
            fontSize: 12,
            color: smoother ? "#d99727" : "#888888",
          }}>
            Reduces the quality of the waterfall
          </p>
        </div>
        <SettingsRow label={<SettingLabel>Waterfall Drawing and Zoom Style</SettingLabel>}>
          <SettingSelect
            aria-label="Waterfall Drawing and Zoom Style"
            value={historyFill}
            title="Accretive: draws the current cropped buffer; zooming chops historical context. Immutable: retains full-width history for later pan and zoom."
            onChange={(e) =>
              dispatch(setWaterfallHistoryFill(e.target.value as "accretive" | "immutable"))
            }
          >
            <option value="accretive" title="Draws current cropped data; zooming chops historical context.">Accretive</option>
            <option value="immutable" title="Preserves full-frame history for subsequent zoom and pan.">Immutable</option>
          </SettingSelect>
        </SettingsRow>
      </SectionGrid>
    </SettingsSectionBlock>
  );
};

const PreferencesExtrasSection: React.FC = () => {
  return (
    <PreferencesExtrasRoot>
      <SettingsSectionBlock data-settings-section="extras">
        <ExtrasSectionTitle>Extras</ExtrasSectionTitle>
        <Attribution>
          <AttributionTitle>Attribution</AttributionTitle>
          <AttributionRow>
            <AttributionBadge>CC BY-SA</AttributionBadge>
            <span>
              Tower data provided by{" "}
              <AttributionLink
                href="https://opencellid.org/"
                target="_blank"
                rel="noopener noreferrer"
              >
                OpenCellID
              </AttributionLink>
              .
            </span>
          </AttributionRow>
          <AttributionDetail>
            CC BY-SA 4.0 license. Not for commercial use without proper
            licensing.
          </AttributionDetail>
          <AttributionSourceRow>
            <AttributionBadge>SDR++</AttributionBadge>
            <span>
              Waterfall colormaps adapted from the{" "}
              <AttributionLink
                href="https://github.com/AlexandreRouma/SDRPlusPlus/tree/master/root/res/colormaps"
                target="_blank"
                rel="noopener noreferrer"
              >
                SDR++ colormap collection
              </AttributionLink>
              .
            </span>
          </AttributionSourceRow>
          <AttributionAuthorList aria-label="SDR++ waterfall colormap authors">
            <AttributionAuthor>
              <AttributionAuthorName>Youssef Touil</AttributionAuthorName>
              <span> — Classic</span>
            </AttributionAuthor>
            <AttributionAuthor>
              <AttributionAuthorName>Paul (PD0SWL)</AttributionAuthorName>
              <span> — Classic Green</span>
            </AttributionAuthor>
            <AttributionAuthor>
              <AttributionAuthorName>Ryzerth</AttributionAuthorName>
              <span> — Electric, Grey Scale, WebSDR</span>
            </AttributionAuthor>
            <AttributionAuthor>
              <AttributionAuthorName>csete</AttributionAuthorName>
              <span> — GQRX</span>
            </AttributionAuthor>
            <AttributionAuthor>
              <AttributionAuthorName>B.I.D.S.</AttributionAuthorName>
              <span> — Inferno, Magma, Plasma, Viridis</span>
            </AttributionAuthor>
            <AttributionAuthor>
              <AttributionAuthorName>Yaroslav Andrianov</AttributionAuthorName>
              <span> — Smoke, Temper Colors, Vivid</span>
            </AttributionAuthor>
            <AttributionAuthor>
              <AttributionAuthorName>Google AI</AttributionAuthorName>
              <span> — Turbo</span>
            </AttributionAuthor>
          </AttributionAuthorList>
        </Attribution>

        <ExtrasTowerGrid $columns={4} data-columns="4" aria-label="Featured extras">
          {FOOTER_LINK_CARDS.slice(0, 6).map((card) => (
            <LinkCardItemView key={card.title} {...card} />
          ))}
          <ExtrasTowerDance />
        </ExtrasTowerGrid>
        <LinkCardGrid $columns={4} data-columns="4" aria-label="Useful links">
          {FOOTER_LINK_CARDS.slice(6).map((card) => (
            <LinkCardItemView key={card.title} {...card} />
          ))}
        </LinkCardGrid>
      </SettingsSectionBlock>
    </PreferencesExtrasRoot>
  );
};

interface PreferencesRouteProps {
  /**
   * When provided, the shared app shell owns the MainLayout + PreferencesSidebar
   * (so it persists across navigation) and owns the page-level scroll container.
   * When omitted, PreferencesRoute renders its own self-contained layout (used
   * in isolation/tests).
   */
  containerRef?: React.RefObject<HTMLDivElement | null>;
}

const PreferencesContent: React.FC = () => {
  const extrasSlot = useContext(MainLayoutFullWidthSlotContext);

  return (
    <>
      <PageContent>
        <PageInner>
          <PageTitle>Preferences &amp; Extras</PageTitle>
          <PageSubtitle>
            App-wide preferences. I/Q Capture and Snapshot defaults are applied on
            the visualizer page.
          </PageSubtitle>
          <ThemeSettingsSection />
          <WaterfallSettingsSection />
          <SdrSettingsSection />
          <LoginSettingsSection />
          <IqCaptureSettingsSection />
          <SnapshotSettingsSection />
        </PageInner>
      </PageContent>
      {extrasSlot && createPortal(<PreferencesExtrasSection />, extrasSlot)}
    </>
  );
};

export const PreferencesRoute: React.FC<PreferencesRouteProps> = ({
  containerRef,
}) => {
  // Standalone mode (no shell container provided): render the layout +
  // sidebar ourselves so the page works in isolation and in tests.
  if (containerRef === undefined) {
    return <PreferencesRouteStandalone />;
  }

  return <PreferencesContent />;
};

/** Self-contained preferences page: own MainLayout + sidebar + section scroll-spy. */
const PreferencesRouteStandalone: React.FC = () => {
  const location = useLocation();
  const pageRef = useRef<HTMLDivElement | null>(null);
  const { activeSectionId, scrollToSection } = useSettingsSectionScrollSpy({
    containerRef: pageRef,
    sectionIds: PREFERENCES_SECTIONS.map((s) => s.id),
    requestedSectionId: new URLSearchParams(location.search).get("section"),
  });

  return (
    <MainLayout
      fullPageScroll
      scrollContainerRef={pageRef}
      sidebar={
        <PreferencesSidebar
          sections={PREFERENCES_SECTIONS}
          activeSectionId={activeSectionId}
          onSectionClick={scrollToSection}
        />
      }
    >
      <PreferencesContent />
    </MainLayout>
  );
};

export default PreferencesRoute;
