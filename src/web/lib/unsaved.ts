import { useBlocker } from "@tanstack/react-router";

/** While `dirty`, leaving the page (a link, the tab bar, ⌘K, closing the tab) asks before throwing the edits away. */
export function useUnsavedGuard(dirty: boolean) {
  useBlocker({
    shouldBlockFn: () => !window.confirm("You have unsaved changes. Leave without saving them?"),
    enableBeforeUnload: dirty,
    disabled: !dirty,
  });
}
