import * as Atom from "effect/reactivity/Atom";

import type { TabRoutes } from "../routes.ts";

/**
 * The tab whose list a back action is uncovering, while it slides into view. React Navigation
 * focuses the list only once the slide has ended.
 */
export const returningTabAtom = Atom.make<keyof TabRoutes | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:returning-tab"),
);
