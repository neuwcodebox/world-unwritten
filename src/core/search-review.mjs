import { abortable, Fault } from './files.mjs';
import { norm } from './search.mjs';
import { runSteward } from './steward.mjs';

// Collect parallel tool calls from the same conversation turn without delaying
// published reads or cursor pages.
const collectMs = 40;

function searchKey({ terms, filters, context }) {
  return JSON.stringify([
    norm(terms),
    filters.site ? norm(filters.site) : null,
    filters.section ? norm(filters.section) : null,
    filters.year ?? null,
    context ?? null,
  ]);
}

function response(out, revision, scoped, reviewed = false, absent = false) {
  if (!scoped) {
    return { ...out, revision };
  }
  let availability = 'not_indexed';
  if (out.results.length) {
    availability = 'available';
  } else if (absent) {
    availability = 'absent';
  } else if (reviewed) {
    availability = 'unconfirmed';
  }
  return { ...out, revision, availability };
}

function uniqueSearches(calls) {
  const unique = new Map();
  for (const call of calls) {
    if (call.signal?.aborted) {
      continue;
    }
    const key = searchKey(call);
    if (!unique.has(key)) {
      unique.set(key, { id: 'q' + (unique.size + 1), calls: [] });
    }
    unique.get(key).calls.push(call);
  }
  return [...unique.values()];
}

async function rankSearches(world, docs, identity, calls, signal) {
  const ranked = await Promise.all(
    uniqueSearches(calls).map(async (row) => {
      const call = row.calls[0];
      try {
        const out = await world.search(docs, identity, call.query, { signal });
        return { ...row, call, out };
      } catch (error) {
        for (const waiting of row.calls) {
          waiting.reject(error);
        }
        return null;
      }
    }),
  );
  return ranked.filter((row) => row && row.calls.some((call) => !call.signal?.aborted));
}

function reviewRequest({ id, call, out }) {
  return {
    id,
    query: call.query,
    matches: out.results,
    ...(call.context ? { context: call.context } : {}),
    ...(Object.keys(call.filters).length ? { scope: { terms: call.terms, ...call.filters } } : {}),
    ...(call.listing ? { discover: 'listing' } : {}),
  };
}

export class SearchReviews {
  constructor(world) {
    this.world = world;
    this.pending = new Map();
  }

  async complete(call) {
    const { world } = this;
    const { terms, filters, offset, docs, revision, identity, sid, chatTurn, signal } = call;
    const listing = !terms;
    const scoped = listing || Object.keys(filters).length > 0;
    if (offset || typeof world.lib.runner?.master !== 'function') {
      const out = await world.search(docs, identity, call.query, { offset, signal });
      return response(out, revision, scoped);
    }

    const group = JSON.stringify([sid, chatTurn, identity.id, [...identity.roles].sort()]);
    return abortable(
      () =>
        new Promise((resolve, reject) => {
          this.collect(group, {
            query: call.query,
            context: call.context,
            terms,
            filters,
            signal,
            announce: call.announce,
            identity,
            sid,
            listing,
            scoped,
            resolve,
            reject,
          });
        }),
      signal,
    );
  }

  collect(group, call) {
    const pending = this.pending.get(group);
    if (pending) {
      pending.push(call);
      return;
    }
    const entries = [call];
    this.pending.set(group, entries);
    // A cancelled caller can return before the shared review finishes cleaning up.
    void this.world
      .use(async () => {
        await new Promise((resolve) => setTimeout(resolve, collectMs));
        this.pending.delete(group);
        await this.world.queue(() => this.flush(entries));
      })
      .catch((error) => {
        if (this.pending.get(group) === entries) {
          this.pending.delete(group);
        }
        for (const entry of entries) {
          entry.reject(error);
        }
      });
  }

  async flush(entries) {
    const { world } = this;
    const calls = entries.filter((call) => !call.signal?.aborted);
    if (!calls.length) {
      return;
    }
    const { identity, sid } = calls[0];
    const controller = new AbortController();
    const { signal } = controller;
    let activeCalls = calls;
    const cancelWhenUnused = () => {
      if (activeCalls.every((call) => call.signal?.aborted)) {
        controller.abort(new Fault('CANCELLED', 'The search was cancelled.', 499));
      }
    };
    const signals = new Set(calls.map((call) => call.signal).filter(Boolean));
    for (const source of signals) {
      source.addEventListener('abort', cancelWhenUnused, { once: true });
    }

    try {
      cancelWhenUnused();
      signal.throwIfAborted();
      await world.assertSameAccess(identity);
      const meta = await world.meta();
      const docs = await world.load(meta.head);
      const ready = await rankSearches(world, docs, identity, calls, signal);
      if (!ready.length) {
        return;
      }

      activeCalls = ready.flatMap((row) => row.calls);
      cancelWhenUnused();
      signal.throwIfAborted();
      const searches = ready.map(reviewRequest);
      const listeners = new Set(activeCalls.map((call) => call.announce));
      const announce = (event) => {
        for (const listener of listeners) {
          listener(event);
        }
      };

      // One master turn, one prepared draft, one all-or-nothing publication.
      const turn = await runSteward(
        world,
        meta,
        identity,
        sid,
        { tool: 'search', searches },
        signal,
        announce,
      );
      const reviewed = turn.result.status === 'done';
      const absent = new Set(reviewed ? (turn.result.absent ?? []) : []);
      for (const { id, call, calls, out } of ready) {
        const result = response(
          turn.search?.get(id) ?? out,
          turn.revision,
          call.scoped,
          reviewed,
          absent.has(id),
        );
        for (const waiting of calls) {
          waiting.resolve(result);
        }
      }
    } finally {
      for (const source of signals) {
        source.removeEventListener('abort', cancelWhenUnused);
      }
    }
  }
}
