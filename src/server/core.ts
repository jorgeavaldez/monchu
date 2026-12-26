/**
 * The running backend as the core's host serves it to the facets. Apart from `session.ts`, so the server, which only
 * relays to the core, never loads the facet's code.
 */
import { defineFacet, defineRegistry, type PluginFacet } from "@earendil-works/chord";
import { CoreLink, type LoginState, type Principal } from "../api/contract.ts";
import type { Monchu } from "../core/backend.ts";

/** One login in progress: owned by the connection that started or resumed it, else parked until one resumes it. */
export type HeldLogin = {
  id: string;
  person: boolean;
  /** The principal key of the connection that started it. */
  connection: string;
  owner: LoginOwner | undefined;
  state: LoginState;
  controller: AbortController;
  answer(prompt: number, value: string | null): void;
  timer: ReturnType<typeof setTimeout> | undefined;
};

/** The connection holding a login: its state shows the login, and drops it a while after it finishes. */
export type LoginOwner = { show(run: HeldLogin): void; expire(run: HeldLogin): void };

/**
 * The running backend, and the logins whose connection dropped, by id: a reload loads a fresh copy of the facets, and a
 * client back on a new connection still resumes them.
 */
export type CoreValue = { readonly monchu: Monchu; readonly parked: Map<string, HeldLogin> };

/** The backend for the facets, which read it at use: the core's own facet contributes it, and never reloads. */
export const Core = defineRegistry<CoreValue, CoreValue | undefined>("monchu.core", { version: 1 });

/** The core host's base facet: `Core`, with the backend the host serves. */
export function coreFacet(monchu: Monchu): PluginFacet<Principal> {
  const value: CoreValue = { monchu, parked: new Map() };
  return {
    name: "monchu.core",
    facet: defineFacet<Principal>((host, self) => {
      host.serve(Core, { compose: (table) => table[0]?.value });
      self.contribute(Core, value);
      host.serve(CoreLink, () => ({}));
    }),
  };
}
