import { randomUUID } from "node:crypto";
import type { WorkerBinding, WorkerLease, WorkerOwner, WorkerSpec } from "../workers.ts";
import { checkoutBusy, location } from "./checkout.ts";
import { check, contentionMs, ledgerBusy, retryBusy, type Assignment, type Store } from "./store.ts";
import { processIdentity } from "./tmux.ts";
import { draining, held, interrupt, loseWorker, post, workerDrained } from "./work.ts";

function matches(job: Assignment | undefined, owner: WorkerOwner) {
  return job?.id === owner.assignment && job.revision === owner.revision && !!job.admitted &&
    (job.state === "running" || job.state === "waiting") && !job.localScope;
}

// Local cancellation handles are disposable. The reservation, process identity
// and result delivery are durable, and always refer to one invocation.
export class Workers {
  private db: Store;
  private thread: string;
  private token: string;
  private fault: (message: string) => void;
  private local = new Map<string, { owner: WorkerOwner; controller: AbortController }>();
  private failed = new Map<string, WorkerOwner>();
  closing = false;

  constructor(db: Store, thread: string, token: string, fault: (message: string) => void) {
    this.db = db;
    this.thread = thread;
    this.token = token;
    this.fault = fault;
  }

  binding(job: Assignment): WorkerBinding {
    const owner = { assignment: job.id, revision: job.revision };
    return {
      owner,
      enqueue: (spec, signal) => retryBusy(() => this.enqueue(owner, spec), signal),
      pending: () => this.db.pending(job.id).some(m => m.kind === "worker" && !m.receipt),
    };
  }

  // Never abort inside a transaction: the runner can synchronously finish a
  // queued call and try to reserve capacity for its next worker.
  check(job: Assignment | undefined) {
    // Cancel from the tail, so removing a deferred head cannot pump an
    // otherwise stopped sibling while its own abort is still pending.
    for (const { owner, controller } of [...this.local.values()].reverse()) {
      if (this.closing || !matches(job, owner)) controller.abort();
    }
  }

  // A dead child whose terminal write failed cannot be reaped by the
  // orphan sweep while this Pi is still alive. Never retry its tool or
  // publish the unacknowledged result. Retire it at the next writable tick.
  recover() {
    const db = this.db;
    for (const [id, owner] of this.failed) {
      db.write(() => {
        db.owner(this.thread, this.token);
        const job = db.job(owner.assignment);
        loseWorker(db, id, this.token, job);
        if (matches(job, owner)) interrupt(db, job, "Worker settlement failed; inspect /subagents");
      });
      this.failed.delete(id);
    }
  }

  private authorized(owner: WorkerOwner) {
    const db = this.db;
    db.owner(this.thread, this.token);
    const job = db.job(owner.assignment);
    check(!this.closing && !this.failed.size && job.thread === this.thread && matches(job, owner) && !db.thread(job.thread)?.diverged,
      "Worker assignment stopped or changed; inspect /threads before continuing");
    return job;
  }

  private enqueue(owner: WorkerOwner, spec: WorkerSpec): WorkerLease {
    const db = this.db;
    const id = randomUUID();
    const { checkout, cwd } = location(spec.cwd);
    const controller = new AbortController();
    const parallel = db.write(() => {
      const job = this.authorized(owner);
      check(job.state === "running" && !job.wait && !held(db, job) && !draining(db, job), "Worker starts paused or stopped");
      // The parallel flag authorizes sharing the assignment's own checkout,
      // not an arbitrary other checkout supplied via subagent.cwd.
      const parallel = job.parallel && checkout === db.thread(job.thread)!.checkout ? 1 : 0;
      db.run(`INSERT INTO workers(id,assignment,revision,owner,name,session,agent,cwd,checkout,writable,parallel,background,state)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'queued')`, id, job.id, job.revision, this.token, spec.name, spec.sessionId,
      spec.agent, cwd, checkout, Number(spec.writable), parallel, Number(spec.background));
      return parallel;
    });
    const checkCheckout = (job: Assignment) => {
      const dest = location(spec.cwd);
      check(dest.cwd === cwd && dest.checkout === checkout, "Worker checkout changed while queued");
      // Waiting synchronously on another editor can deadlock two coordinators.
      check(!spec.writable || parallel || !checkoutBusy(db, checkout, job.id, true),
        `Checkout busy: ${checkout}. Use a read-only worker or wait for the other assignment.`);
    };
    this.local.set(id, { owner, controller });
    let busyUntil: number | undefined;
    return {
      id, signal: controller.signal,
      admit: () => {
        try {
          const admitted = db.write(() => {
            const job = this.authorized(owner);
            if (held(db, job) || draining(db, job)) return false;
            const count = db.get<{ n: number }>(`SELECT count(*) n FROM workers w JOIN assignments a ON w.assignment=a.id
              WHERE a.root=? AND w.state IN ('starting','running')`, job.root)!.n;
            if (count >= db.job(job.root).workerLimit) return false;
            checkCheckout(job);
            check(db.run("UPDATE workers SET state='starting' WHERE id=? AND state='queued'", id), "Worker already admitted");
            return true;
          });
          busyUntil = undefined; // legitimate capacity and pause waits have no deadline
          return admitted;
        } catch (error) {
          // The runner already retries this FIFO head until it is admitted
          // or cancelled. Bound consecutive ledger failures, not time queued.
          if (!ledgerBusy(error)) throw error;
          busyUntil ??= performance.now() + contentionMs;
          if (performance.now() >= busyUntil) throw error;
          return false;
        }
      },
      started: async (pid, signal) => {
        // The child is still waiting at its start gate. Never send the go byte
        // until this write is committed. A failed write cannot authorize work.
        const birth = processIdentity(pid);
        check(birth, "Could not identify worker process");
        await retryBusy(() => db.write(() => {
          const job = this.authorized(owner);
          check(!held(db, job) && !draining(db, job), "Worker starts paused before launch");
          checkCheckout(job);
          check(db.run("UPDATE workers SET state='running',pid=?,birth=? WHERE id=? AND state='starting'", pid, birth, id),
            "Worker reservation expired");
        }), signal ?? controller.signal);
      },
      finish: async (status, text) => {
        try {
          return await retryBusy(() => db.write(() => {
            const job = db.job(owner.assignment);
            const current = db.runtime(this.thread)?.token === this.token && matches(job, owner);
            const publish = current && !this.closing && !db.thread(this.thread)?.diverged;
            const message = publish && spec.background ? post(db, job, job.id, "worker", text) : null;
            check(db.run(`UPDATE workers SET state=?,message=?,discarded=? WHERE id=? AND owner=?
              AND state IN ('queued','starting','running')`, status, message, Number(!publish), id, this.token), "Worker already resolved");
            workerDrained(db, job);
            if (current && this.closing) interrupt(db, job, "Closed with headless work outstanding; inspect /subagents");
            return publish;
          }));
        } catch (error) {
          this.failed.set(id, owner);
          this.fault(`Could not record worker ${spec.name}: ${error}`);
          throw error;
        } finally {
          this.local.delete(id);
        }
      },
    };
  }
}
