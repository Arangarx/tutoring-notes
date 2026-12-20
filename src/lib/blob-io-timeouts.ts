/** Per-call caps so one hung blob list, fetch, or delete cannot consume the delete deadline. */
export const BLOB_DELETE_CALL_TIMEOUT_MS = 15_000;
export const BLOB_LIST_PAGE_TIMEOUT_MS = 15_000;
export const EVENTS_FETCH_TIMEOUT_MS = 15_000;

export async function withTimeout<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(label));
        }, ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
