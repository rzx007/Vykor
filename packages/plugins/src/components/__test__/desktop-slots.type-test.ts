import type { DesktopComposerPlacement, DesktopSlotDeclarations } from "@vykor/plugin-contracts/desktop";
import { expectTypeOf } from "vitest";
import type { z } from "zod";
import type { DESKTOP_SLOT_SCHEMAS } from "../desktop-slot-schemas.js";

type LoaderDeclarations = {
  [P in keyof typeof DESKTOP_SLOT_SCHEMAS]: z.input<(typeof DESKTOP_SLOT_SCHEMAS)[P]>;
};

// An optional never field forbids mixing variants in TypeScript and has no JSON value.
type JsonFields<T> = T extends object ? {
  [K in keyof T as T[K] extends undefined
    ? ({} extends Pick<T, K> ? never : K)
    : K]: T[K];
} : T;
type JsonSlots<T> = { [P in keyof T]: P extends DesktopComposerPlacement ? JsonFields<T[P]> : T[P] };

expectTypeOf<JsonSlots<LoaderDeclarations>>().branded.toEqualTypeOf<JsonSlots<DesktopSlotDeclarations>>();

type MixedComposerEntry = { id: string; title: string; icon: string; targetId: string; component: string };
expectTypeOf<MixedComposerEntry>().not.toMatchTypeOf<DesktopSlotDeclarations[DesktopComposerPlacement]>();
