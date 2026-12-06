import React, { createContext, useState } from "react";
import { memo } from "react";
import styled from "styled-components";
import { NAPTSidebarHeader } from "@n-apt/spectrum";
import { SidebarRoutesNav } from "@n-apt/spectrum";
import { CollapsedToggleButton } from "@n-apt/spectrum";
import { ContentArea } from "@n-apt/app/Layout";
import { useLocation } from "react-router";
import { useSidebarNavigationScroll } from "@n-apt/app/hooks/useSidebarNavigationScroll";
import { AuthenticatedOnly } from "@n-apt/app/auth/AuthenticatedOnly";

const NavigationContainer = memo(styled.nav<{ $fullPageScroll?: boolean }>`
  display: flex;
  flex-direction: column;
  width: ${(props) => `${props.theme.layout.sidebarWidth}px`};
  min-width: ${(props) => `${props.theme.layout.sidebarMinWidth}px`};
  max-width: 500px;
  height: 100vh;
  background-color: ${(props) => props.theme.background};
  border-right: 1px solid ${(props) => props.theme.border};
  position: sticky;
  top: 0;
  overflow-y: auto;
  overflow-x: visible;
  box-sizing: border-box;
  resize: horizontal;

  ${(props) =>
    props.$fullPageScroll &&
    `
      align-self: flex-start;
    `}
`);

const SidebarContent = memo(styled.div`
  flex: 1;
  display: flex;
  flex-direction: column;
  padding-bottom: calc(
    ${(props) => props.theme.spacing.xxl} + env(safe-area-inset-bottom, 0px)
  );
`);

const MainLayoutContainer = memo(styled.div<{ $fullPageScroll?: boolean }>`
  display: flex;
  width: 100%;
  height: 100vh;
  overflow: hidden;
  transition: all 0.3s ease;

  ${(props) =>
    props.$fullPageScroll &&
    `
      flex-direction: column;
      overflow-y: auto;
      overflow-x: hidden;
    `}
`);

const MainLayoutRow = memo(styled.div`
  display: flex;
  flex: 0 0 auto;
  width: 100%;
  min-height: 100vh;
  overflow: visible;
`);

const FullWidthLayoutSlot = styled.div`
  flex: 0 0 auto;
  width: 100%;
`;

const StyledContentArea = memo(styled(ContentArea)<{ $fullPageScroll?: boolean }>`
  position: relative;

  ${(props) =>
    props.$fullPageScroll &&
    `
      overflow: visible;
    `}
`);

export const MainLayoutFullWidthSlotContext = createContext<
  HTMLDivElement | null
>(null);

interface MainLayoutProps {
  children: React.ReactNode;
  sidebar: React.ReactNode;
  showRouteNavigation?: boolean;
  isSidebarOpen?: boolean;
  onSidebarOpenChange?: (open: boolean) => void;
  fullPageScroll?: boolean;
  scrollContainerRef?: React.Ref<HTMLDivElement>;
}

export const MainLayout: React.FC<MainLayoutProps> = ({
  children,
  sidebar,
  showRouteNavigation = true,
  isSidebarOpen: controlledIsSidebarOpen,
  onSidebarOpenChange,
  fullPageScroll = false,
  scrollContainerRef,
}) => {
  const [internalIsSidebarOpen, setInternalIsSidebarOpen] = useState(true);
  const [fullWidthSlot, setFullWidthSlot] = useState<HTMLDivElement | null>(
    null,
  );

  const isSidebarOpen =
    controlledIsSidebarOpen !== undefined
      ? controlledIsSidebarOpen
      : internalIsSidebarOpen;
  const setIsSidebarOpen = (open: boolean) => {
    if (onSidebarOpenChange) {
      onSidebarOpenChange(open);
    }
    setInternalIsSidebarOpen(open);
  };

  const location = useLocation();

  const path = location.pathname;
  const { navigationContainerRef, sidebarToggleRef, handleTabClick } =
    useSidebarNavigationScroll({ path });

  const navigation = isSidebarOpen ? (
    <NavigationContainer
      ref={navigationContainerRef}
      $fullPageScroll={fullPageScroll}
    >
      <NAPTSidebarHeader
        onToggleClick={() => setIsSidebarOpen(false)}
        toggleRef={sidebarToggleRef}
      />
      {showRouteNavigation ? (
        <AuthenticatedOnly>
          <SidebarRoutesNav pathname={path} onRouteClick={handleTabClick} />
        </AuthenticatedOnly>
      ) : null}
      <SidebarContent>{sidebar}</SidebarContent>
    </NavigationContainer>
  ) : null;

  return (
    <MainLayoutFullWidthSlotContext.Provider
      value={fullPageScroll ? fullWidthSlot : null}
    >
      <>
        {!isSidebarOpen && (
          <CollapsedToggleButton onClick={() => setIsSidebarOpen(true)} />
        )}
        {fullPageScroll ? (
          <MainLayoutContainer
            ref={scrollContainerRef}
            $fullPageScroll
          >
            <MainLayoutRow>
              {navigation}
              <StyledContentArea $fullPageScroll>
                {children}
              </StyledContentArea>
            </MainLayoutRow>
            <FullWidthLayoutSlot ref={setFullWidthSlot} />
          </MainLayoutContainer>
        ) : (
          <MainLayoutContainer ref={scrollContainerRef}>
            {navigation}
            <StyledContentArea>{children}</StyledContentArea>
          </MainLayoutContainer>
        )}
      </>
    </MainLayoutFullWidthSlotContext.Provider>
  );
};

export default MainLayout;
