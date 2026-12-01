/* eslint-disable @typescript-eslint/no-require-imports */
const assert = require("node:assert/strict");
const { test } = require("node:test");
const {
  MAX_FIRESTORE_SAVE_ATTEMPTS,
  withFirestoreRetry,
} = require("../dist/services/firestoreRetry");

test("Firestore writes retry transient failures with exponential backoff", async () => {
  const delays = [];
  let attempts = 0;

  const result = await withFirestoreRetry(
    async () => {
      attempts += 1;
      if (attempts < 3) {
        const error = new Error("temporary outage");
        error.code = "unavailable";
        throw error;
      }
      return "saved";
    },
    {
      sleep: async (delayMs) => delays.push(delayMs),
      random: () => 0,
    }
  );

  assert.equal(result, "saved");
  assert.equal(attempts, 3);
  assert.deepEqual(delays, [250, 500]);
});

test("Firestore writes stop after the fixed maximum attempts", async () => {
  let attempts = 0;
  const delays = [];

  await assert.rejects(
    withFirestoreRetry(
      async () => {
        attempts += 1;
        const error = new Error("still unavailable");
        error.code = 14;
        throw error;
      },
      {
        sleep: async (delayMs) => delays.push(delayMs),
        random: () => 0,
      }
    ),
    /still unavailable/
  );

  assert.equal(attempts, MAX_FIRESTORE_SAVE_ATTEMPTS);
  assert.equal(delays.length, MAX_FIRESTORE_SAVE_ATTEMPTS - 1);
});

test("Firestore writes do not retry permanent failures", async () => {
  let attempts = 0;

  await assert.rejects(
    withFirestoreRetry(async () => {
      attempts += 1;
      const error = new Error("permission denied");
      error.code = "permission-denied";
      throw error;
    }),
    /permission denied/
  );

  assert.equal(attempts, 1);
});
