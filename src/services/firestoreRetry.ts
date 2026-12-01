export const MAX_FIRESTORE_SAVE_ATTEMPTS = 5;
const INITIAL_RETRY_DELAY_MS = 500;
const MAX_RETRY_DELAY_MS = 8_000;

type RetryOptions = {
  maxAttempts?: number;
  initialDelayMs?: number;
  maxDelayMs?: number;
  sleep?: (delayMs: number) => Promise<void>;
  random?: () => number;
};

function isRetryableFirestoreError(error: unknown): boolean {
  if (!error || typeof error !== "object" || !("code" in error)) {
    return false;
  }

  const code = String((error as { code: unknown }).code).toLowerCase();
  return [
    "4",
    "8",
    "10",
    "13",
    "14",
    "aborted",
    "deadline-exceeded",
    "deadline_exceeded",
    "internal",
    "resource-exhausted",
    "resource_exhausted",
    "unavailable",
    "unknown",
  ].includes(code);
}

const defaultSleep = (delayMs: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, delayMs));

export async function withFirestoreRetry<T>(
  operation: () => Promise<T>,
  options: RetryOptions = {}
): Promise<T> {
  const maxAttempts = options.maxAttempts ?? MAX_FIRESTORE_SAVE_ATTEMPTS;
  const initialDelayMs = options.initialDelayMs ?? INITIAL_RETRY_DELAY_MS;
  const maxDelayMs = options.maxDelayMs ?? MAX_RETRY_DELAY_MS;
  const sleep = options.sleep ?? defaultSleep;
  const random = options.random ?? Math.random;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (attempt >= maxAttempts || !isRetryableFirestoreError(error)) {
        throw error;
      }

      const exponentialDelay = Math.min(
        maxDelayMs,
        initialDelayMs * 2 ** (attempt - 1)
      );
      // Jitter between 50% and 100% to avoid synchronized retry bursts.
      const delayMs = Math.floor(exponentialDelay * (0.5 + random() * 0.5));
      await sleep(delayMs);
    }
  }

  throw new Error("Firestore retry loop exited unexpectedly");
}
