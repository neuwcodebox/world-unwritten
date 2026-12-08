import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';

export function requestOwner(app, route, body, owner = app.owner) {
  const headers = { 'x-world-owner': owner };
  if (body === undefined) {
    return fetch(app.origin + route, { headers });
  }

  headers['content-type'] = 'application/json';
  return fetch(app.origin + route, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
}

export async function requestOwnerJson(app, route, body) {
  const response = await requestOwner(app, route, body);
  assert.ok(response.ok, `Expected a successful response from ${route}, got ${response.status}`);
  return response.json();
}

export async function waitForJob(readStatus, accepts = (status) => status.finished) {
  const deadline = performance.now() + 5000;
  let status;
  do {
    status = await readStatus();
    if (accepts(status)) {
      return status;
    }
    await delay(10);
  } while (performance.now() < deadline);

  assert.fail(`Job did not reach the expected state. Last status: ${JSON.stringify(status)}`);
}
