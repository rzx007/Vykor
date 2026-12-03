import type { DesktopContributionCatalog, DesktopResourceRequest } from "@vykor/plugin-contracts/desktop";

export type ApprovedDesktopCatalog = Omit<DesktopContributionCatalog, "diagnostics">;
export type ApprovedDesktopResourceRequest = DesktopResourceRequest & { revision: number };
export const DESKTOP_EXTENSION_READ_FEATURE = "scopedDesktopExtensions";
/** Wire format of the desktop contribution catalog, separate from its installation revision. */
export const DESKTOP_CATALOG_VERSION = 2;

export type {
  DesktopPlacement,
  DesktopComposerPlacement,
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
  DESKTOP_COMPOSER_PLACEMENTS,
  isDesktopComposerPlacement,
  DESKTOP_SIDEBAR_ICONS,
  isDesktopSettingValue,
  isOptionalDesktopPermission,
} from "@vykor/plugin-contracts/desktop";
