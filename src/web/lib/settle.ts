export const UNREACHABLE = "Could not reach the app. Check your connection and try again.";

/**
 * An auth call that always settles. The auth client returns `{ data, error }`
 * for an answer it understood, but throws when the request fails outright
 * (server down, connection dropped) and can wait forever when nothing answers.
 * Either way the sign-in button stayed on "Signing in…" (2026-12-02). Here a
 * throw or `ms` without an answer becomes an error the page can show.
 */
export async function settle<T>(call: Promise<T>, ms = 20_000): Promise<T | { data: null; error: { message: string } }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      call,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("timed out")), ms);
      }),
    ]);
  } catch {
    return { data: null, error: { message: UNREACHABLE } };
  } finally {
    clearTimeout(timer);
  }
}
