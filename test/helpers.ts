// What the test files share: waiting.
export const sleep = (ms: number) =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** Resolves with the first truthy value that `check` gives. */
export async function until<T>(
  what: string,
  check: () => T | Promise<T>,
  ms = 5000,
): Promise<Exclude<T, false | null | undefined | 0 | "">> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value as Exclude<T, false | null | undefined | 0 | "">;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(15);
  }
}
