import { useCallback, useState } from "react";
import type { AppPage } from "../../components/app-navigation";
import type { ProviderView } from "../providers/provider-page";

/** What another part of the app asks a page to show once it opens. */
export type PageRequest =
  | { page: "skills"; discovery: true }
  | { page: "providers"; view: ProviderView };

export interface PageNavigation {
  activePage: AppPage;
  /** The request for the active page until the page consumes it. */
  request: PageRequest | null;
  navigate(page: AppPage): void;
  open(request: PageRequest): void;
  consumeRequest(): void;
}

export const MAX_KEEP_ALIVE_PAGES = 3;

/**
 * Maintains a bounded LRU of mounted top-level pages so hot tabs switch instantaneously
 * without pinning every visited module's DOM and subscriptions in renderer memory forever.
 */
export function recordKeepAlivePage(
  order: readonly AppPage[],
  activePage: AppPage,
  maxPages = MAX_KEEP_ALIVE_PAGES,
): AppPage[] {
  const limit = Math.max(1, Math.floor(maxPages));
  if (order.at(-1) === activePage && order.length <= limit) return [...order];
  const filtered = order.filter((page) => page !== activePage);
  filtered.push(activePage);
  return filtered.length > limit ? filtered.slice(filtered.length - limit) : filtered;
}

export function usePageNavigation(): PageNavigation {
  const [location, setLocation] = useState<{ page: AppPage; request: PageRequest | null }>({ page: "workbench", request: null });

  // Page and request change in one render, so the page mounts with its request.
  const navigate = useCallback((page: AppPage) => setLocation({ page, request: null }), []);
  const open = useCallback((request: PageRequest) => setLocation({ page: request.page, request }), []);
  const consumeRequest = useCallback(() => setLocation((current) => (current.request ? { ...current, request: null } : current)), []);

  return { activePage: location.page, request: location.request, navigate, open, consumeRequest };
}
