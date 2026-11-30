import { expect, it } from "vitest";
import { DESKTOP_PLACEMENTS, indexDesktopSlots, isDesktopSettingValue } from "../desktop.js";

it("indexes the open slots including main.page and diagnoses unknown slots", () => {
  const slots = Object.fromEntries(DESKTOP_PLACEMENTS.map((p, i) => [p, [{ id: `entry-${i}` }]]));
  const result = indexDesktopSlots({ schemaVersion: 1, slots: { ...slots, other: [] } });
  expect(result.candidates.map(c => c.placement)).toEqual(DESKTOP_PLACEMENTS);
  expect(result.candidates.map(c => c.placement)).toContain("main.page");
  expect(result.diagnostics.map(d => d.code)).toEqual(["desktop_slot_unknown"]);
});

it("reserves IDs globally, including a workbench and items in unrecognized slots", () => {
  const result = indexDesktopSlots({ schemaVersion: 1, slots: {
    "start.visual": [{ id: "same" }, { id: "reserved" }, { id: "usable" }, { id: "/" }],
    "main.page": [{ id: "same" }],
    "not.exposed": [{ id: "reserved" }],
  } });
  expect(result.candidates.map(c => c.id)).toEqual(["usable"]);
  expect(result.diagnostics.map(d => d.code)).toContain("desktop_id_duplicate");
});

it.each([null, { schemaVersion: 2, slots: {} }, { schemaVersion: 1, slots: [] }, { schemaVersion: 1, slots: {} }])
  ("reports an invalid manifest before file access", value => {
    expect(indexDesktopSlots(value).diagnostics).not.toHaveLength(0);
  });

it("uses the same constraints for setting defaults and stored edits", () => {
  const manifest = { schemaVersion: 1, slots: { "settings.extension": [{id:"config"}] } };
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
