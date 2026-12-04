import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  annex, main, neighbor, packet, policy, ready, stamp, terminal, unknownMAC,
  primary, newPrefix, kioskA, kioskB, kioskMAC_A, kioskMAC_B, lateOld, lateOldMAC,
  router, heartbeat, stationNeighbor, renumberPolicy, migrationRequest,
} from './lab.mjs';

const cliEntry = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'townlink.mjs');

function cli(directory) {
  const file = join(directory, 'verified.sqlite');
  function invoke(command, input, reference) {
    const outcome = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cliEntry,
      '--db', file, '--at', stamp(reference), command], { input: JSON.stringify(input), encoding: 'utf8', timeout: 10000 });
    if (outcome.status !== 0) throw new Error(command + ' @' + reference + ' ' + (outcome.stderr || outcome.error || ''));
    return JSON.parse(outcome.stdout);
  }
  function fail(command, input, reference) {
    const outcome = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cliEntry,
      '--db', file, '--at', stamp(reference), command], { input: JSON.stringify(input), encoding: 'utf8', timeout: 10000 });
    assert.notEqual(outcome.status, 0, command + ' 应当被拒收');
    return JSON.parse(outcome.stderr);
  }
  return { file, invoke, fail };
}

function baselineDrill() {
  const directory = mkdtempSync(join(tmpdir(), 'townlink-demo-'));
  const { invoke } = cli(directory);
  try {
    invoke('initial', policy(), 0);
    invoke('capture', ready('first', 2), 3);
    const initial = invoke('status', { scope: main }, 4);
    assert.equal(initial.state, 'ready');
    invoke('capture', packet('incorrect', [neighbor('unexpected', 5, { mac: unknownMAC })]), 6);
    const alert = invoke('status', { scope: main }, 6);
    assert.equal(alert.state, 'blocked');
    invoke('incident', { id: 'desk-check', owner: 'desk', operator: 'ops', scope: main, code: 'neighbor_blocked',
      key: terminal }, 7);
    invoke('capture', packet('confirmed', [neighbor('renewed', 10)]), 10);
    const resolution = invoke('incident-resolve', { id: 'desk-check', operator: 'desk',
      decision: 'recovered', note: '现场重新核对到登记端口和设备' }, 11);
    assert.deepEqual(resolution.evidence, ['renewed']);
    assert.equal(invoke('status', { scope: annex }, 11).state, 'unobserved');
    const history = invoke('timeline', { scope: main, start: stamp(1), end: stamp(12) }, 12);
    assert.deepEqual(history.periods.map(({ decision }) => decision.state), ['unobserved', 'ready', 'blocked', 'ready']);
    const verified = invoke('verify', {}, 12);
    assert.equal(verified.sequence, 6);
    return { initial: initial.state, detected: alert.state, recovered: resolution.decision,
      historicalStates: history.periods.length, verifiedOperations: verified.sequence };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

// 同一次合成演练覆盖：新段证据迟到、旧段提前失效收口、终端持续接入新段。
function migrationDrill() {
  const directory = mkdtempSync(join(tmpdir(), 'townlink-migration-'));
  const { invoke, fail } = cli(directory);
  try {
    // 1. 冻结基线政策：东办理点 counter 网段只有旧段 2001:db8:10::/64 与柜面 console。
    invoke('initial', policy(), 0);
    invoke('capture', packet('mig-old-batch', [
      router('mig-old-router', 2, { prefixes: [{ prefix: primary, validSeconds: 600, preferredSeconds: 200,
        autonomous: true, onLink: true }] }),
      neighbor('mig-old-console', 2),
      heartbeat('mig-old-beat', 2),
    ]), 3);
    assert.equal(invoke('status', { scope: main }, 4).state, 'ready');

    // 2. 经既有 proposal/review 安装新地址段政策（旧段+新段并存，两台自助终端登记在新段 kiosk 口）。
    const proposal = invoke('proposal', { id: 'mig-proposal', operator: 'planner',
      expectedPolicy: 'base', candidate: renumberPolicy('renumber', 10) }, 5);
    invoke('review', { id: 'mig-proposal', operator: 'auditor', decision: 'approve',
      digest: proposal.digest }, 6);

    // 3. 办理登记：声明旧段、新段与批准续用期限（到第 400 秒）。
    const registered = invoke('migration', migrationRequest(), 11);
    assert.equal(registered.phase, 'registered');
    assert.equal(registered.sequence, 5);
    assert.equal(registered.renewUntil, stamp(400));

    // 4. 新段证据迟到：第 13 秒尝试开始切换时，新段没有任何收录证据，必须拒收。
    const early = fail('migration-switch', { id: 'mig-east', operator: 'ops-lead' }, 13);
    assert.equal(early.error, 'migration_new_prefix_unverified');
    const waiting = invoke('migration-status', { id: 'mig-east' }, 13);
    assert.equal(waiting.phase, 'registered');
    assert.equal(waiting.new.kind, 'missing');
    assert.equal(waiting.new.ready, false);

    // 5. 旧前缀在第 30 秒被报告停止优选：preferred 仅 5 秒，valid 120 秒（第 31 秒收录）。
    invoke('capture', packet('mig-deprecate-batch', [
      router('mig-old-deprecate', 30, { preference: 'low',
        prefixes: [{ prefix: primary, validSeconds: 120, preferredSeconds: 5,
          autonomous: true, onLink: true }] }),
      neighbor('mig-old-console-refresh', 30),
      heartbeat('mig-deprecate-beat', 30),
    ]), 31);

    // 6. 新段证据迟到到达：观察采集于第 12 秒，第 40 秒才收录（合格通告 + 两台对应终端 + 心跳）。
    invoke('capture', packet('mig-new-batch', [
      router('mig-new-router', 12, { preference: 'high', routerSeconds: 90,
        prefixes: [{ prefix: newPrefix, validSeconds: 600, preferredSeconds: 300,
          autonomous: true, onLink: true }] }),
      stationNeighbor('mig-kiosk-a', 12, 'kiosk', kioskA, kioskMAC_A),
      stationNeighbor('mig-kiosk-b', 12, 'kiosk', kioskB, kioskMAC_B),
      heartbeat('mig-new-beat', 12),
    ]), 40);

    // 7. 开始切换：新段核验通过；锁定第 41 秒已登记的旧地址清单（仅柜面 console）。
    const switched = invoke('migration-switch',
      { id: 'mig-east', operator: 'ops-lead', note: '新段合格通告与两台自助终端证据齐备' }, 41);
    assert.equal(switched.phase, 'switched');
    assert.deepEqual(switched.snapshot.map((item) => item.address), [terminal]);
    assert.equal(switched.verification.qualified, true);
    assert.equal(switched.legacyDeadline, stamp(150)); // min(实际有效到 30+120, 批准续用到 400)

    // 8. 后来加入的终端拿旧地址：证据本身合格，但不在切换锁定清单内，不得开旧地址。
    invoke('capture', packet('mig-latejoin-batch', [
      stationNeighbor('mig-late-old', 44, 'terminal', lateOld, lateOldMAC),
    ]), 45);
    const mid = invoke('migration-status', { id: 'mig-east' }, 46);
    assert.equal(mid.phase, 'switched');
    assert.equal(mid.old.kind, 'deprecated');
    assert.equal(mid.old.renewUntil, stamp(400));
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
    assert.equal(mid.summary.lateJoinDenied, 1);
    assert.equal(mid.summary.newConnectedTerminals, 2);

    // 9. 旧前缀提前失效：第 60 秒收到 validSeconds=0 的撤回通告，续用范围即时收口到第 60 秒。
    invoke('capture', packet('mig-withdraw-batch', [
      router('mig-old-withdraw', 60, { routerSeconds: 60,
        prefixes: [{ prefix: primary, validSeconds: 0, preferredSeconds: 0,
          autonomous: true, onLink: true }] }),
      heartbeat('mig-withdraw-beat', 60),
    ]), 61);
    const closed = invoke('migration-status', { id: 'mig-east' }, 62);
    assert.equal(closed.old.kind, 'withdrawn');
    assert.equal(closed.old.closure.code, 'old_prefix_withdrawn');
    assert.equal(closed.old.closure.at, stamp(60));
    assert.deepEqual(closed.old.closure.evidence, ['mig-old-withdraw']);
    const consoleClosed = closed.old.legacyTerminals.find((item) => item.address === terminal);
    assert.equal(consoleClosed.state, 'closed');
    assert.equal(consoleClosed.reason, 'old_prefix_withdrawn');
    assert.equal(consoleClosed.closedAt, stamp(60));
    assert.equal(invoke('status', { scope: main }, 62).advertised
      .find((item) => item.prefix === primary).kind, 'withdrawn');

    // 10. 完成旧段退场；重复办理被拒。
    const retired = invoke('migration-retire', { id: 'mig-east', operator: 'ops',
      note: '旧前缀提前撤回，承诺续用范围已收口；新段两台自助终端各自有据，旧段正式退场' }, 70);
    assert.equal(retired.phase, 'retired');
    assert.equal(retired.retiredAt, stamp(70));
    const duplicate = fail('migration-retire', { id: 'mig-east', operator: 'ops' }, 71);
    assert.equal(duplicate.error, 'retire_exists');

    // 11. 旧段退场后才晚到的有效旧观察（采集于 58 秒，收录于 80 秒）：保留证据但只能解释过去。
    invoke('capture', packet('mig-latevalid-batch', [
      router('mig-late-old-router', 58, { preference: 'medium',
        prefixes: [{ prefix: primary, validSeconds: 200, preferredSeconds: 10,
          autonomous: true, onLink: true }] }),
      neighbor('mig-late-console', 58),
      heartbeat('mig-late-beat', 58),
    ]), 80);
    const final = invoke('migration-status', { id: 'mig-east' }, 81);
    assert.equal(final.phase, 'retired');
    assert.equal(final.retirement.at, stamp(70));
    assert.equal(final.old.legacyTerminals.find((item) => item.address === terminal).state, 'retired');
    assert.equal(final.summary.newConnectedTerminals, 2);
    for (const address of [kioskA, kioskB]) {
      const terminalView = final.new.terminals.find((item) => item.address === address);
      assert.equal(terminalView.state, 'connected');
      assert.ok(terminalView.evidence.length > 0);
    }
    const lateIds = final.old.lateArrivals.map((item) => item.id);
    assert.ok(lateIds.includes('mig-late-old-router'));
    assert.ok(lateIds.includes('mig-late-console'));
    assert.ok(final.new.evidence.includes('mig-new-router'));

    // 12. 历史复查：第 59 秒的视角（已知到 81 秒）仍能解释晚到证据支撑的当时续用；第 65 秒已收口。
    const past = invoke('migration-status',
      { id: 'mig-east', reference: stamp(59), knownAt: stamp(81) }, 81);
    assert.equal(past.phase, 'switched');
    assert.equal(past.old.kind, 'preferred');
    const consolePast = past.old.legacyTerminals.find((item) => item.address === terminal);
    assert.equal(consolePast.state, 'allowed');
    assert.equal(consolePast.until, stamp(178));
    assert.deepEqual(consolePast.evidence, ['mig-late-console']);
    const past65 = invoke('migration-status',
      { id: 'mig-east', reference: stamp(65), knownAt: stamp(81) }, 81);
    const consolePast65 = past65.old.legacyTerminals.find((item) => item.address === terminal);
    assert.equal(consolePast65.state, 'closed');
    assert.equal(consolePast65.closedAt, stamp(60));
    assert.equal(past65.old.closure.code, 'old_prefix_withdrawn');

    // 13. 日志重放与审计覆盖新办理类型；别名命令可用。
    const verified = invoke('verify', {}, 81);
    assert.equal(verified.sequence, 12);
    assert.equal(verified.facts, 16);
    assert.equal(verified.policy, 2);
    assert.equal(invoke('audit', { kind: 'migration' }, 81).results.length, 1);
    assert.equal(invoke('audit', { kind: 'migration-switch' }, 81).results.length, 1);
    assert.equal(invoke('audit', { kind: 'migration-retire' }, 81).results.length, 1);
    assert.equal(invoke('renumber-status', { id: 'mig-east' }, 81).phase, 'retired');

    return {
      lateNewEvidence: 'rejected_at_switch_then_verified_on_arrival',
      oldEarlyExpiry: closed.old.closure.code,
      scopeClosedAt: closed.old.closure.at,
      lateOldJoinDenied: mid.summary.lateJoinDenied,
      newTerminalsConnected: final.summary.newConnectedTerminals,
      lateOldEvidenceExplainsPast: consolePast.state + '@' + consolePast.until,
      verifiedOperations: verified.sequence,
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

const baseline = baselineDrill();
const migration = migrationDrill();
console.log(JSON.stringify({ baseline, migration }));
