// Rate governor for write traffic.
//
// Encodes what the host was measured to enforce rather than what it documents.
// The published ceilings of 80 per minute and 500 per hour never fired, nor did
// the 180 a minute that a points system of five points a write against 900 a
// minute implies: 536 a minute held for 40 seconds. Refusals came at 882 a
// minute and above in one session and at 662 in another, each costing the
// minute that retry-after names (traces/envelope-github*.log). The enforced
// limit is not a fixed rate, and a client cannot see it before it fires.
//
// Two behaviours follow. We target 150 per minute, well under the lowest rate
// any session refused. And rising latency is treated as an early warning, so
// concurrency is reduced before a refusal arrives.
//
// Raising it was measured again for a machine sync of an install's size
// (src/analysis/sync-speed.mjs, rrd-sandbox, 2026-12-10; random 256 KiB
// chunks, 8 in flight). 42 MB, 160 chunks: 65-66 s at 150 a minute, 37-38 s
// at 300, 37-62 s at 450, none refused (the 450 runs went at about 265 a
// minute, 38 s of them). 126 MB, 480 chunks, one run of each: 202 s at 150
// (about 145 a minute for 3.4 minutes) and none refused; 514 s at 300, seven
// refusals, each a pause. So a higher rate paid only for a sync shorter than
// about a minute and lost badly on a longer one. Where the sustained ceiling
// lies these runs do not say: the 300 run came after about 1,400 writes in
// the twenty minutes before it, which may have been what the host counted,
// and no run held a rate between 150 and 300 for minutes. GraphQL commits of
// 16 chunks each (one request for 4 MB) were faster than the 150 a minute
// kept here: 48 s for the 42 MB against 65 s (the trial timed its cleanup
// commit too), in 13 requests against 167, though commits on one branch go
// one after another and one of the eleven failed outright (499). A large
// machine sync on GitHub now goes that way (GitHubHost._commitInParts(),
// which asks again after a lost answer and checks whether it landed); the
// whole sync, measured in three rounds, is in src/host/github.js.

const DEFAULTS = {
  ratePerMin: 150,
  concurrency: 8,
  minConcurrency: 1,
  backpressureRatio: 1.6,   // sustained median this much above baseline means slow down
  sampleWindow: 12,         // requests per latency sample
  retries: 3,               // refusals honoured before a write gives up
  // The bucket's capacity, which is the largest burst the governor lets
  // through at concurrency. A bucket as deep as a minute's rate let each sync
  // of a long history open at several hundred writes a minute, which the
  // service's points system refuses, and each refusal costs its retry-after:
  // measured on the 1 GB history, sustained throughput fell to a third of the
  // configured rate. Twenty is under a tenth of a minute at the enforced
  // ceiling, so a burst never looks like a sustained rate.
  burst: 20
};

export class RateLimited extends Error {
  constructor(retryAfterSeconds) {
    super(`rate limited, retry after ${retryAfterSeconds}s`);
    this.name = "RateLimited";
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export class Governor {
  constructor(options = {}) {
    const config = { ...DEFAULTS, ...options };
    this.ratePerMin = config.ratePerMin;
    this.concurrency = config.concurrency;
    /** Where concurrency returns to once latency does. */
    this.maxConcurrency = config.concurrency;
    this.minConcurrency = config.minConcurrency;
    this.backpressureRatio = config.backpressureRatio;
    this.retries = config.retries;
    this.burst = Math.min(config.burst, this.ratePerMin);
    this.sampleWindow = config.sampleWindow;
    this.onEvent = options.onEvent || (() => {});

    this._tokens = this.burst;
    this._lastRefill = Date.now();
    this._latencies = [];
    this._baseline = null;
    this.stats = { issued: 0, refused: 0, waitedMs: 0, backoffs: 0, halvings: 0, recoveries: 0 };
  }

  _refill() {
    const now = Date.now();
    const elapsed = (now - this._lastRefill) / 60000;
    if (elapsed <= 0) return;
    this._tokens = Math.min(this.burst, this._tokens + elapsed * this.ratePerMin);
    this._lastRefill = now;
  }

  /** Block until a write token is available. */
  async _takeToken() {
    for (;;) {
      this._refill();
      if (this._tokens >= 1) {
        this._tokens -= 1;
        return;
      }
      const deficit = 1 - this._tokens;
      const waitMs = Math.ceil((deficit / this.ratePerMin) * 60000);
      this.stats.waitedMs += waitMs;
      await sleep(waitMs);
    }
  }

  _observe(ms) {
    this._latencies.push(ms);
    if (this._latencies.length < this.sampleWindow) return;
    const median = quantile(this._latencies, 0.5);
    this._latencies = [];
    if (this._baseline === null) {
      this._baseline = median;
      return;
    }
    if (median > this._baseline * this.backpressureRatio && this.concurrency > this.minConcurrency) {
      this.concurrency = Math.max(this.minConcurrency, Math.floor(this.concurrency / 2));
      this.stats.halvings++;
      this.onEvent({
        type: "backpressure",
        medianMs: Math.round(median),
        baselineMs: Math.round(this._baseline),
        concurrency: this.concurrency
      });
    } else if (median < this._baseline * 1.1) {
      this._baseline = Math.min(this._baseline, median);
      // Latency is back where it started, so the width can be too. Halving
      // without this was a ratchet: one slow window cost the whole session
      // its concurrency, and a wall clock measured through it measured the
      // ratchet.
      if (this.concurrency < this.maxConcurrency) {
        this.concurrency = Math.min(this.maxConcurrency, this.concurrency * 2);
        this.stats.recoveries++;
        this.onEvent({ type: "recovered", medianMs: Math.round(median), concurrency: this.concurrency });
      }
    }
  }

  /**
   * Run one governed write. `fn` should throw RateLimited on a 403 or 429 so the
   * governor can honour retry-after rather than hammering.
   */
  async write(fn, { retries = this.retries } = {}) {
    for (let attempt = 0; ; attempt++) {
      await this._takeToken();
      const started = Date.now();
      try {
        const result = await fn();
        this.stats.issued++;
        this._observe(Date.now() - started);
        return result;
      } catch (err) {
        if (!(err instanceof RateLimited) || attempt >= retries) throw err;
        this.stats.refused++;
        this.stats.backoffs++;
        this.concurrency = Math.max(this.minConcurrency, Math.floor(this.concurrency / 2));
        const waitMs = Math.max(1000, err.retryAfterSeconds * 1000);
        this.onEvent({
          type: "refused",
          retryAfterSeconds: err.retryAfterSeconds,
          concurrency: this.concurrency,
          attempt: attempt + 1
        });
        this._tokens = 0;
        await sleep(waitMs);
      }
    }
  }

  /**
   * Run many governed writes, respecting the current concurrency. Each
   * worker re-reads the width before taking a task, so a halving under
   * backpressure retires workers mid-batch rather than after it; a recovery
   * takes effect from the next batch, since workers are not added.
   */
  async all(taskFns) {
    const tasks = [...taskFns];
    const results = new Array(tasks.length);
    let next = 0;
    let failure = null;

    const worker = async (id) => {
      for (;;) {
        if (failure) return;
        // Worker 0 never retires, so a batch always finishes.
        if (id > 0 && id >= this.concurrency) return;
        const index = next++;
        if (index >= tasks.length) return;
        try {
          results[index] = await this.write(tasks[index]);
        } catch (err) {
          failure = failure || err;
          return;
        }
      }
    };

    const workers = [];
    for (let i = 0; i < Math.max(1, this.concurrency); i++) workers.push(worker(i));
    await Promise.all(workers);
    if (failure) throw failure;
    return results;
  }

  /** Seconds a batch of this size will take at the current sustained rate. */
  estimateSeconds(writeCount) {
    return (writeCount / this.ratePerMin) * 60;
  }
}

function quantile(values, q) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
