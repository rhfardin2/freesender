import { useQuery, type QueryClient } from "@tanstack/react-query";
import { api } from "./api";

export type Me = { id: string; name: string; email: string; twoFactorEnabled: boolean };

/**
 * Who is signed in, straight from the server. The dashboard guards on this
 * (not on the auth library's client cache), so the answer right after a
 * sign-in or sign-up is never stale.
 */
export function useMe() {
  return useQuery({ queryKey: ["me"], queryFn: () => api<Me>("/me"), retry: false, staleTime: 0 });
}

/** Call after any sign-in, sign-up or sign-out so no cached answer survives. */
export function resetSession(queryClient: QueryClient, needsSetup = false) {
  queryClient.clear();
  queryClient.setQueryData(["setup-status"], { needsSetup });
}
