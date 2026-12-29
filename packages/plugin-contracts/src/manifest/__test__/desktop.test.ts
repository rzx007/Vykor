import { expect, it } from "vitest";
import { DESKTOP_PLACEMENTS, indexDesktopSlots, isDesktopSettingValue } from "../desktop.js";

it("indexes named views and assigns their slot and title", () => {
  const views = Object.fromEntries(DESKTOP_PLACEMENTS.map((slot, i) => [`entry-${i}`, { slot }]));
  const result = indexDesktopSlots({ name: "demo", views });
  expect(result.candidates.map(c => c.placement)).toEqual(DESKTOP_PLACEMENTS);
  expect(result.candidates[0]?.declaration).toMatchObject({ id: "entry-0", title: "demo" });
});

it("uses the same constraints for setting defaults and stored edits", () => {
  const manifest = { name: "demo", views: { config: { slot: "settings.extension" as const } } };
  const field = { id: "sort", title: "排序", type: "enum" as const, options: ["时间", "名称"], default: "时间" };
  expect(indexDesktopSlots({ ...manifest, settings: [field] }).settings).toEqual([field]);
  expect(isDesktopSettingValue(field, "名称")).toBe(true);
  expect(isDesktopSettingValue(field, false)).toBe(false);
  for (const settings of [[{ ...field, default: "other" }], [field, field], [{...field, id: "__proto__"}], [{...field, options: [1]}]]) {
    const indexed = indexDesktopSlots({ ...manifest, settings });
    expect(indexed.settings).toBeUndefined();
    expect(indexed.diagnostics.map(issue => issue.code)).toContain("desktop_settings_invalid");
  }
});
