import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { useComposerDraftStore, type DraftId } from "../composerDraftStore";
import type { AppRouter } from "../router";
import { useUiStateStore } from "../uiStateStore";

const isEnvironmentId = Schema.is(EnvironmentId);

function toEnvironmentId(value: unknown): EnvironmentId | null {
  return typeof value === "string" && isEnvironmentId(value) ? value : null;
}

function lastVisitedEnvironmentId(): EnvironmentId | null {
  let best: { readonly id: EnvironmentId; readonly at: number } | null = null;
  for (const [key, visitedAt] of Object.entries(
    useUiStateStore.getState().threadLastVisitedAtById,
  )) {
    const ref = parseScopedThreadKey(key);
    const at = Date.parse(visitedAt);
    if (ref !== null && isEnvironmentId(ref.environmentId) && Number.isFinite(at)) {
      if (best === null || at > best.at) best = { id: ref.environmentId, at };
    }
  }
  return best?.id ?? null;
}

export function readRouterPriorityEnvironment(router: AppRouter): EnvironmentId | null {
  const params = (router.matchRoutes(router.state.location).at(-1)?.params ?? {}) as Readonly<
    Record<string, unknown>
  >;
  const draftEnv =
    typeof params.draftId === "string"
      ? (useComposerDraftStore.getState().getDraftSession(params.draftId as DraftId)
          ?.environmentId ?? null)
      : null;
  return (
    toEnvironmentId(params.environmentId) ?? toEnvironmentId(draftEnv) ?? lastVisitedEnvironmentId()
  );
}

let activeReader: (() => EnvironmentId | null) | null = null;

export function setWebPriorityEnvironmentReader(reader: () => EnvironmentId | null): void {
  activeReader = reader;
}

export function readInitialWebPriorityEnvironment(): Option.Option<EnvironmentId> {
  return Option.fromNullishOr(activeReader ? activeReader() : lastVisitedEnvironmentId());
}
