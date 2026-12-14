// A per-key async mutex. run(keys, fn) waits until it holds every key, runs fn, and releases them in any case. Keys
// are taken in sorted order, so two runs that need the same keys can never wait on each other. Used to keep edits
// that stop and restart the same managed map from overlapping.
export function createKeyedLock() {
  const tails = new Map();

  async function acquire(key) {
    const previous = tails.get(key) || Promise.resolve();
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    const tail = previous.then(() => held);
    tails.set(key, tail);
    await previous;
    return () => {
      release();
      if (tails.get(key) === tail) tails.delete(key);
    };
  }

  return {
    async run(keys, fn) {
      const releases = [];
      try {
        for (const key of [...new Set((keys || []).map(String))].sort()) releases.push(await acquire(key));
        return await fn();
      } finally {
        for (const release of releases.reverse()) release();
      }
    },
    pending() {
      return tails.size;
    }
  };
}
