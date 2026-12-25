const weights = { low: 0, normal: 1, high: 2 };

// One admission point for every operation taking a browser tab. Only runnable
// work consumes a slot. Requests sharing a key retain submission order.
export class TaskQueue {
  #pending = [];
  #active = new Set();
  #stopped = false;

  constructor(limit, maxWaiting = 100) {
    this.limit = limit;
    this.maxWaiting = maxWaiting;
  }

  get stats() {
    return {
      active_slots: this.#active.size, max_slots: this.limit,
      waiting: this.#pending.length, max_waiting: this.maxWaiting,
    };
  }

  get full() {
    return this.#pending.length >= this.maxWaiting;
  }

  run(work, { keys = () => [], priority = "normal", task, dependencies = [], timeoutMs = 0, onReady, onStart } = {}) {
    if (this.#stopped) return Promise.reject(new Error("SERVER_INTERRUPTED"));
    if (this.full) return Promise.reject(new Error("QUEUE_FULL"));
    return new Promise((resolve, reject) => {
      const entry = { work, keys, priority, task, dependencies, onReady, onStart, resolve, reject, enqueued: Date.now() };
      this.#pending.push(entry);
      if (timeoutMs > 0) {
        entry.deadline = entry.enqueued + timeoutMs;
        entry.timer = setTimeout(() => this.#remove(entry, "QUEUE_TIMEOUT"), timeoutMs);
      }
      this.#drain();
    });
  }

  cancel(task) {
    const entry = this.#pending.find((item) => item.task === task);
    if (entry) this.#remove(entry, "CANCELLED");
    return Boolean(entry);
  }

  // Workers finalize results after releasing their slot. Wake children only
  // after the parent record and its result check have reached a terminal state.
  settled(task) {
    if (this.#stopped) return;
    for (const entry of [...this.#pending]) {
      if (!entry.dependencies.includes(task)) continue;
      if (task.status !== "completed" || task.details?.session_warning) {
        this.#remove(entry, "DEPENDENCY_FAILED");
      } else if (entry.dependencies.every(t => t.status === "completed" && !t.details?.session_warning)) {
        entry.dependencies = [];
        entry.onReady?.();
      }
    }
    this.#drain();
  }

  // Do not dispatch more work while the process is disconnecting. Outstanding
  // task markers remain available to the next server.
  stop() {
    this.#stopped = true;
    for (const item of this.#pending) clearTimeout(item.timer);
  }

  #remove(entry, reason) {
    const i = this.#pending.indexOf(entry);
    if (i === -1) return;
    this.#pending.splice(i, 1);
    clearTimeout(entry.timer);
    entry.reject(new Error(reason));
    this.#drain();
  }

  #drain() {
    while (!this.#stopped && this.#active.size < this.limit && this.#pending.length) {
      const reserved = new Set();
      for (const active of this.#active) {
        for (const key of active.locks) reserved.add(key);
      }
      let next;
      let highest = -Infinity;
      const now = Date.now();
      for (const item of this.#pending) {
        // Re-evaluate bindings after the previous turn may have created a chat.
        try {
          if (item.deadline && now >= item.deadline) throw new Error("QUEUE_TIMEOUT");
          item.locks = item.keys();
        } catch (err) {
          item.error = err;
          next = item;
          break;
        }
        const blocked = item.locks.some((key) => reserved.has(key));
        for (const key of item.locks) reserved.add(key);
        if (blocked || item.dependencies.length || item.task?.cancelRequested) continue;
        // Promote long waits to avoid starvation under a stream of urgent tasks.
        const rank = (weights[item.priority] ?? 1) + Math.floor((now - item.enqueued) / 30000);
        if (rank > highest) {
          highest = rank;
          next = item;
        }
      }
      if (!next) break;
      this.#pending.splice(this.#pending.indexOf(next), 1);
      clearTimeout(next.timer);
      if (next.error) {
        next.reject(next.error);
        continue;
      }
      this.#active.add(next);
      if (next.task) next.task.queue_position = null;
      this.#execute(next);
    }
    this.#pending.forEach(({ task }, i) => {
      if (task) task.queue_position = i + 1;
    });
  }

  async #execute(entry) {
    try {
      entry.onStart?.();
      entry.resolve(await entry.work());
    } catch (err) {
      entry.reject(err);
    } finally {
      this.#active.delete(entry);
      this.#drain();
    }
  }
}
