/**
 * Shared by the preloads that act on a run once it has a private store, which is from the moment the
 * process has run its first statement on that store's database.
 */
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';

/** @returns {() => boolean} Whether the process has used a private store */
export function watchForPrivateStore() {
  let used = false;
  for (const name of ['exec', 'prepare']) {
    const run = DatabaseSync.prototype[name];
    DatabaseSync.prototype[name] = function watched(...args) {
      used ||= this.location()?.includes('vat-private-store-') === true;
      return run.apply(this, args);
    };
  }
  return () => used;
}

/**
 * Take over what the process hands its parse workers once it has a private store.
 *
 * @param {(worker: Worker, send: () => void) => void} take - Given each job in place of its worker,
 *   and what hands the job over
 */
export function takeJobsOfPrivateStore(take) {
  const hasPrivateStore = watchForPrivateStore();
  const postMessage = Worker.prototype.postMessage;
  Worker.prototype.postMessage = function post(...args) {
    const send = () => postMessage.apply(this, args);
    if (hasPrivateStore()) take(this, send);
    else send();
  };
}
