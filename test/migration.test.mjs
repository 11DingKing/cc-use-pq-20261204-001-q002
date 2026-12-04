import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execute } from '../lib/service.mjs';
import {
  at, stamp, main, policy, packet, router, neighbor, heartbeat,
  primary, terminal, newPrefix, kioskA, kioskB, kioskMAC_A, kioskMAC_B,
  lateOld, lateOldMAC, stationNeighbor, renumberPolicy, migrationRequest,
} from '../examples/lab.mjs';

function workspace(t) {
  const folder = mkdtempSync(join(tmpdir(), 'townlink-migration-test-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const path = join(folder, 'cases.sqlite');
  return { path, run(command, body, second) { return execute(path, command, body, at(second)); } };
}

const oldLongPrefix = { prefix: primary, validSeconds: 600, preferredSeconds: 200, autonomous: true, onLink: true };
const newKioskBatch = (id = 'mig-new-batch', second = 12) => packet(id, [
  router('mig-new-router', second, { preference: 'high', routerSeconds: 90,
    prefixes: [{ prefix: newPrefix, validSeconds: 600, preferredSeconds: 300, autonomous: true, onLink: true }] }),
  stationNeighbor('mig-kiosk-a', second, 'kiosk', kioskA, kioskMAC_A),
  stationNeighbor('mig-kiosk-b', second, 'kiosk', kioskB, kioskMAC_B),
  heartbeat('mig-new-beat', second),
]);

function installApprovedRenumber(run, registerAt = 11) {
  run('initial', policy(), 0);
  run('capture', packet('mig-old-batch', [
    router('mig-old-router', 2, { prefixes: [oldLongPrefix] }),
    neighbor('mig-old-console', 2),
    heartbeat('mig-old-beat', 2),
  ]), 3);
  const proposal = run('proposal', { id: 'mig-proposal', operator: 'planner',
    expectedPolicy: 'base', candidate: renumberPolicy('renumber', 10) }, 5);
  run('review', { id: 'mig-proposal', operator: 'auditor', decision: 'approve', digest: proposal.digest }, 6);
  return run('migration', migrationRequest(), registerAt);
}

test('one drill combines late new evidence, early old expiry and persistent new-segment terminals', (t) => {
  const { run } = workspace(t);
  installApprovedRenumber(run);

  assert.throws(() => run('migration-switch', { id: 'mig-east', operator: 'ops-lead' }, 13),
    { code: 'migration_new_prefix_unverified' });
  const waiting = run('migration-status', { id: 'mig-east' }, 13);
  assert.equal(waiting.phase, 'registered');
  assert.equal(waiting.new.kind, 'missing');
  assert.equal(waiting.new.ready, false);

  run('capture', packet('mig-deprecate-batch', [
    router('mig-old-deprecate', 30, { preference: 'low',
      prefixes: [{ prefix: primary, validSeconds: 120, preferredSeconds: 5, autonomous: true, onLink: true }] }),
    neighbor('mig-old-console-refresh', 30),
    heartbeat('mig-deprecate-beat', 30),
  ]), 31);
  run('capture', newKioskBatch(), 40);

  const switched = run('migration-switch', { id: 'mig-east', operator: 'ops-lead', note: '证据齐备' }, 41);
  assert.equal(switched.phase, 'switched');
  assert.deepEqual(switched.snapshot.map((item) => item.address), [terminal]);
  assert.equal(switched.legacyDeadline, stamp(150));
  assert.throws(() => run('migration-switch', { id: 'mig-east', operator: 'ops-lead' }, 42),
    { code: 'switch_exists' });

  run('capture', packet('mig-latejoin-batch', [
    stationNeighbor('mig-late-old', 44, 'terminal', lateOld, lateOldMAC),
  ]), 45);
  const mid = run('migration-status', { id: 'mig-east' }, 46);
  assert.equal(mid.old.kind, 'deprecated');
  assert.equal(mid.old.continuationUntil, stamp(150));
  const consoleMid = mid.old.legacyTerminals.find((item) => item.address === terminal);
  assert.equal(consoleMid.state, 'allowed');
  assert.equal(consoleMid.until, stamp(150));
  assert.deepEqual(consoleMid.evidence, ['mig-old-console-refresh']);
  const lateJoin = mid.old.lateTerminals.find((item) => item.address === lateOld);
  assert.equal(lateJoin.state, 'late_join_denied');
  assert.deepEqual(lateJoin.evidence, ['mig-late-old']);
  assert.equal(mid.new.terminals.find((item) => item.address === kioskA).state, 'connected');
  assert.equal(mid.new.terminals.find((item) => item.address === kioskB).state, 'connected');
  assert.deepEqual(mid.new.evidence, ['mig-new-router']);
  assert.deepEqual(mid.summary, {
    legacySnapshot: 1, legacyAllowed: 1, legacyClosed: 0, legacyBlocked: 0,
    lateJoinDenied: 1, newPrefixKind: 'preferred', newAdvertisementQualified: true,
    newRegisteredTerminals: 2, newConnectedTerminals: 2, newReady: true,
  });

  run('capture', packet('mig-withdraw-batch', [
    router('mig-old-withdraw', 60, { routerSeconds: 60,
      prefixes: [{ prefix: primary, validSeconds: 0, preferredSeconds: 0, autonomous: true, onLink: true }] }),
    heartbeat('mig-withdraw-beat', 60),
  ]), 61);
  const closed = run('migration-status', { id: 'mig-east' }, 62);
  assert.equal(closed.old.kind, 'withdrawn');
  assert.equal(closed.old.closure.code, 'old_prefix_withdrawn');
  assert.equal(closed.old.closure.at, stamp(60));
  assert.deepEqual(closed.old.closure.evidence, ['mig-old-withdraw']);
  assert.equal(closed.old.legacyTerminals.find((item) => item.address === terminal).state, 'closed');

  const retired = run('migration-retire', { id: 'mig-east', operator: 'ops', note: '旧段退场' }, 70);
  assert.equal(retired.phase, 'retired');
  assert.throws(() => run('migration-retire', { id: 'mig-east', operator: 'ops' }, 71),
    { code: 'retire_exists' });

  run('capture', packet('mig-latevalid-batch', [
    router('mig-late-old-router', 58, { preference: 'medium',
      prefixes: [{ prefix: primary, validSeconds: 200, preferredSeconds: 10, autonomous: true, onLink: true }] }),
    neighbor('mig-late-console', 58),
    heartbeat('mig-late-beat', 58),
  ]), 80);
  const final = run('migration-status', { id: 'mig-east' }, 81);
  assert.equal(final.phase, 'retired');
  assert.equal(final.old.legacyTerminals.find((item) => item.address === terminal).state, 'retired');
  assert.equal(final.summary.newConnectedTerminals, 2);
  assert.ok(final.old.lateArrivals.map((item) => item.id).includes('mig-late-old-router'));

  const past = run('migration-status',
    { id: 'mig-east', reference: stamp(59), knownAt: stamp(81) }, 81);
  assert.equal(past.phase, 'switched');
  assert.equal(past.old.kind, 'preferred');
  const consolePast = past.old.legacyTerminals.find((item) => item.address === terminal);
  assert.equal(consolePast.state, 'allowed');
  assert.equal(consolePast.until, stamp(178));
  assert.deepEqual(consolePast.evidence, ['mig-late-console']);
  const past65 = run('migration-status',
    { id: 'mig-east', reference: stamp(65), knownAt: stamp(81) }, 81);
  assert.equal(past65.old.legacyTerminals.find((item) => item.address === terminal).state, 'closed');
  assert.equal(past65.old.closure.at, stamp(60));

  const verified = run('verify', {}, 81);
  assert.equal(verified.sequence, 12);
  assert.equal(verified.facts, 16);
  assert.equal(verified.policy, 2);
  assert.equal(run('audit', { kind: 'migration' }, 81).results[0].subject, 'mig-east');
  assert.equal(run('audit', { kind: 'migration-switch' }, 81).results.length, 1);
  assert.equal(run('audit', { kind: 'migration-retire' }, 81).results.length, 1);
  assert.equal(run('migrate-status', { id: 'mig-east' }, 81).phase, 'retired');
});

test('approved and active new policy without qualified evidence cannot start the switch', (t) => {
  const { run } = workspace(t);
  installApprovedRenumber(run, 11);
  const inventory = run('inventory', { includeScheduled: true, reference: stamp(12) }, 12);
  assert.equal(inventory.policy, 'renumber');
  assert.equal(inventory.next, null);
  assert.throws(() => run('migration-switch', { id: 'mig-east', operator: 'ops' }, 12),
    { code: 'migration_new_prefix_unverified' });
  const view = run('migration-status', { id: 'mig-east' }, 12);
  assert.equal(view.new.kind, 'missing');
  assert.equal(view.new.advertisementQualified, false);
  assert.equal(view.new.terminals.length, 2);
  assert.equal(view.new.terminals.every((item) => item.state === 'missing'), true);
});

test('registration enforces future renewal window, known old prefix, disjoint new prefix and one open case', (t) => {
  const { run } = workspace(t);
  run('initial', policy(), 0);
  assert.throws(() => run('migration', migrationRequest({ renewUntil: stamp(0) }), 11), { code: 'renew_time' });
  assert.throws(() => run('migration', migrationRequest({ oldPrefix: '2001:db8:20::/64' }), 11),
    { code: 'old_prefix_unregistered' });
  assert.throws(() => run('migration', migrationRequest({ newPrefix: primary }), 11),
    { code: 'migration_prefix_overlap' });
  const registered = run('migration', migrationRequest(), 11);
  assert.equal(registered.sequence, 2);
  assert.throws(() => run('migration', migrationRequest(), 12), { code: 'migration_exists' });
  assert.throws(() => run('migration', migrationRequest({ id: 'mig-second' }), 13),
    { code: 'migration_open' });
  assert.throws(() => run('migration-status', { id: 'ghost' }, 13), { code: 'missing_migration' });
});

test('retire cannot precede switch and unknown cases are rejected', (t) => {
  const { run } = workspace(t);
  installApprovedRenumber(run);
  assert.throws(() => run('migration-retire', { id: 'mig-east', operator: 'ops' }, 12),
    { code: 'switch_missing' });
  assert.throws(() => run('migration-switch', { id: 'ghost', operator: 'ops' }, 12),
    { code: 'missing_migration' });
  assert.throws(() => run('migration-retire', { id: 'ghost', operator: 'ops' }, 12),
    { code: 'missing_migration' });
});

test('the switch snapshot denies old addresses registered only by a later policy revision', (t) => {
  const { run } = workspace(t);
  installApprovedRenumber(run);
  run('capture', newKioskBatch(), 40);
  run('migration-switch', { id: 'mig-east', operator: 'ops-lead' }, 41);

  const nextPolicy = renumberPolicy('renumber2', 95);
  nextPolicy.sites[0].segments[0].neighbors.push({
    id: 'console2', port: 'terminal', address: '2001:db8:10::21', mac: '02:00:00:00:00:21', required: false,
  });
  const proposal = run('proposal', { id: 'plan2', operator: 'planner',
    expectedPolicy: 'renumber', candidate: nextPolicy }, 90);
  run('review', { id: 'plan2', operator: 'auditor', decision: 'approve', digest: proposal.digest }, 91);
  run('capture', packet('console2-batch', [
    stationNeighbor('console2-obs', 96, 'terminal', '2001:db8:10::21', '02:00:00:00:00:21'),
  ]), 98);

  const view = run('migration-status', { id: 'mig-east' }, 99);
  assert.equal(view.phase, 'switched');
  assert.deepEqual(view.switch.snapshot.map((item) => item.address), [terminal]);
  const later = view.old.lateTerminals.find((item) => item.address === '2001:db8:10::21');
  assert.ok(later, 'later-registered old address must be listed');
  assert.equal(later.registered, true);
  assert.equal(later.state, 'late_join_denied');
  const consoleView = view.old.legacyTerminals.find((item) => item.address === terminal);
  assert.equal(consoleView.state, 'allowed');
  assert.equal(consoleView.until, stamp(122));

  const verified = run('verify', {}, 99);
  assert.equal(verified.sequence, 10);
  assert.equal(verified.facts, 8);
  assert.equal(verified.policy, 3);
});

test('command and field aliases dispatch to the same phased workflow', (t) => {
  const { run } = workspace(t);
  run('initial', policy(), 0);
  const registered = run('migrate', {
    id: 'mig-alias', operator: 'planner', scope: main,
    oldCidr: primary, newCidr: newPrefix, renewalUntil: stamp(400), note: '别名办理',
  }, 11);
  assert.equal(registered.phase, 'registered');
  const view = run('migration-query', { id: 'mig-alias' }, 12);
  assert.equal(view.id, 'mig-alias');
  assert.equal(view.old.prefix, primary);
  assert.equal(view.new.prefix, newPrefix);
  assert.equal(view.registration.operator, 'planner');
  assert.equal(run('migration-info', { id: 'mig-alias' }, 12).phase, 'registered');
  assert.throws(() => run('cutover', { id: 'mig-alias', operator: 'planner' }, 12),
    { code: 'migration_new_prefix_unverified' });
});

test('renewal window accepts a duration and migration-register is a valid entry name', (t) => {
  const { run } = workspace(t);
  run('initial', policy(), 0);
  const registered = run('migration-register', {
    id: 'mig-dur', operator: 'planner', scope: main,
    oldPrefix: primary, newPrefix: newPrefix, renewSeconds: 100,
  }, 10);
  assert.equal(registered.renewUntil, stamp(110));
  const view = run('migration-status', { id: 'mig-dur' }, 11);
  assert.equal(view.old.renewUntil, stamp(110));
  assert.throws(() => run('migration', {
    id: 'bad-dur', operator: 'planner', scope: main,
    oldPrefix: primary, newPrefix: newPrefix, renewDays: 0,
  }, 10), { code: 'range' });
});

test('migration operations survive journal replay with identical projections', (t) => {
  const { run } = workspace(t);
  installApprovedRenumber(run);
  run('capture', newKioskBatch(), 40);
  run('migration-switch', { id: 'mig-east', operator: 'ops-lead' }, 41);
  run('capture', packet('w', [
    router('wd', 60, { routerSeconds: 60, prefixes: [{ prefix: primary, validSeconds: 0, preferredSeconds: 0,
      autonomous: true, onLink: true }] }),
  ]), 61);
  run('migration-retire', { id: 'mig-east', operator: 'ops', note: '退场' }, 70);
  const ok = run('verify', {}, 70);
  assert.equal(ok.digest, run('audit', { limit: 1 }, 70).head.digest);
  const kinds = run('audit', { limit: 50 }, 70).results.map((row) => row.kind);
  for (const kind of ['migration', 'migration-switch', 'migration-retire']) assert.ok(kinds.includes(kind));
});
