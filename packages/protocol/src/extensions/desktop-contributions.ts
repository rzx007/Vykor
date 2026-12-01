import type { DesktopContributionCatalog, DesktopResourceRequest } from "@vykor/plugin-contracts/desktop";

export type ApprovedDesktopCatalog = Omit<DesktopContributionCatalog, "diagnostics">;
export type ApprovedDesktopResourceRequest = DesktopResourceRequest & { revision: number };
export const DESKTOP_EXTENSION_READ_FEATURE = "scopedDesktopExtensions";

export type {
  DesktopPlacement,
  DesktopSidebarIcon,
  DesktopSidebarNavigation,
  DesktopThemeValues,
  DesktopCapability,
  DesktopSettingField,
  DesktopContributionDescription,
  DesktopContributionEntry,
  DesktopContributionCatalog,
  DesktopContributionDiagnostic,
  DesktopContributionResource,
  DesktopResourceRequest,
  DesktopResourceResponse,
} from "@vykor/plugin-contracts/desktop";
export {
  DESKTOP_PLACEMENTS,
  DESKTOP_SIDEBAR_ICONS,
  isDesktopSettingValue,
  isOptionalDesktopPermission,
} from "@vykor/plugin-contracts/desktop";
