import type { DesktopSlotDeclarations } from "@vykor/plugin-contracts/desktop";
import { expectTypeOf } from "vitest";
import type { z } from "zod";
import type { DESKTOP_SLOT_SCHEMAS } from "../desktop-slot-schemas.js";

type LoaderDeclarations = {
  [P in keyof typeof DESKTOP_SLOT_SCHEMAS]: z.input<(typeof DESKTOP_SLOT_SCHEMAS)[P]>;
};

// Compare the fields of intersections such as the two floating window variants.
expectTypeOf<LoaderDeclarations>().branded.toEqualTypeOf<DesktopSlotDeclarations>();
