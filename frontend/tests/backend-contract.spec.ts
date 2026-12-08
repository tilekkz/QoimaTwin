import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { adaptRunV2, createReplayController } from '../src/replay';

// Backend → frontend contract: a run exported by `app.cli simulate --format v2 --include-inline`
// must be accepted by the replay adapter as is. CI sets QOIMA_CONTRACT_RUN to that run.json.
const runPath = process.env.QOIMA_CONTRACT_RUN;

test('backend Run v2 is accepted by the replay adapter without loss of actors or events', () => {
  test.skip(!runPath, 'QOIMA_CONTRACT_RUN is not set (CI generates it from the backend)');
  const raw = JSON.parse(readFileSync(runPath!, 'utf8'));
  const run = adaptRunV2(raw);
  expect(run.run_id).toBe(raw.run_id);
  expect(run.duration_s).toBeGreaterThanOrEqual(raw.horizon_s);
  expect(run.actors).toHaveLength(raw.actors.length);
  expect(run.events).toHaveLength(raw.events.length);
  const replay = createReplayController(run);
  for (const t of [0, run.duration_s / 2, run.duration_s, 0]) expect(() => replay.seek(t)).not.toThrow();
});
