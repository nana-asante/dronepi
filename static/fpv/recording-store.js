// Metadata and frame data must commit together. Listing recordings reads only metadata.
const DB_NAME = "f450-review";
const DB_VERSION = 1;
const STORE_INDEX = "index";
const STORE_RUNS = "runs";

let connection;

/** Open (or initialize on first run) the IndexedDB store holding recording summaries and frames. */
function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      for (const name of [STORE_INDEX, STORE_RUNS]) {
        request.result.createObjectStore(name);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/** Execute one IndexedDB transaction over the given object stores and resolve on commit. */
async function runTransaction(stores, mode, operation) {
  connection ??= openDatabase();
  const db = await connection;

  return new Promise((resolve, reject) => {
    const tx = db.transaction(stores, mode);
    tx.onabort = () =>
      reject(tx.error ?? new Error("Recording transaction aborted"));
    try {
      const request = operation(tx);
      tx.oncomplete = () => resolve(request?.result);
    } catch (error) {
      tx.abort();
      reject(error);
    }
  });
}

export const recordings = {
  /** List all saved recording metadata headers without loading bulky frame payloads. */
  list: () =>
    runTransaction([STORE_INDEX], "readonly", (tx) =>
      tx.objectStore(STORE_INDEX).getAll(),
    ),

  /** Load one full flight recording (metadata, telemetry samples, frames, events) by ID. */
  get: (id) =>
    runTransaction([STORE_RUNS], "readonly", (tx) =>
      tx.objectStore(STORE_RUNS).get(id),
    ),

  /** Atomically commit both recording metadata and full recording payload under one ID. */
  save(run) {
    return runTransaction([STORE_INDEX, STORE_RUNS], "readwrite", (tx) => {
      tx.objectStore(STORE_INDEX).put(run.meta, run.meta.id);
      tx.objectStore(STORE_RUNS).put(run, run.meta.id);
    });
  },

  /** Atomically delete a recording's index metadata and binary run entry by ID. */
  remove(id) {
    return runTransaction([STORE_INDEX, STORE_RUNS], "readwrite", (tx) => {
      tx.objectStore(STORE_INDEX).delete(id);
      tx.objectStore(STORE_RUNS).delete(id);
    });
  },
};
