import { check, code, compare, instant, integer, iso, shape, words } from '../input.mjs';
import { policyAt } from '../registry/captures.mjs';
import { buildPolicy, getBinding, parseScope, scopeKey } from '../topology/policy.mjs';
import { contains, network, parseAddress, overlaps } from '../ipv6/address.mjs';
import { describe, eventIndex } from '../reducer/latest.mjs';

// 一次分阶段改号办理：
//   migration          登记（准备阶段，声明旧段、新段与批准续用期限）
//   migration-switch   核验新段合格通告与对应终端后开始切换，锁定旧地址续用清单
//   migration-retire   办理旧段正式退场
//   migration-status   按参考时刻解释旧段有限用途、收口情况与新段接入证据
//
// 办理状态全部从 operations 日志推导，不另建可变状态表，因此 audit verify 可以重放。

const REGISTER_ALIASES = {
  oldPrefix: ['oldPrefix', 'oldCidr', 'legacyPrefix', 'old'],
  newPrefix: ['newPrefix', 'newCidr', 'targetPrefix', 'nextPrefix', 'new'],
  renewUntil: ['renewUntil', 'renewalUntil', 'renewDeadline', 'extendUntil', 'approvedUntil'],
};
const RENEW_DURATION_KEYS = ['renewSeconds', 'renewalSeconds', 'extendSeconds', 'renewDays'];
const REGISTER_KEYS = ['id', 'operator', 'scope', 'note',
  ...Object.values(REGISTER_ALIASES).flat(), ...RENEW_DURATION_KEYS];

function field(raw, canonical) {
  for (const key of REGISTER_ALIASES[canonical]) {
    if (Object.hasOwn(raw, key) && raw[key] !== undefined) return raw[key];
  }
  return undefined;
}

function queryTime(raw, now) {
  const reference = Object.hasOwn(raw, 'reference') ? instant(raw.reference, 'reference') : now;
  const known = Object.hasOwn(raw, 'knownAt') ? instant(raw.knownAt, 'knownAt') : reference;
  check(reference <= now && known <= now, 'future_query', '不能引用未来状态或材料');
  return { reference, known };
}

function canonicalRegistration(raw, at) {
  shape(raw, 'migration', ['id', 'operator', 'scope'], REGISTER_KEYS);
  const id = code(raw.id, 'migration.id');
  const operator = code(raw.operator, 'migration.operator');
  const scope = parseScope(raw.scope);
  const oldValue = field(raw, 'oldPrefix');
  const newValue = field(raw, 'newPrefix');
  const renewValue = field(raw, 'renewUntil');
  check(oldValue !== undefined, 'missing_field', 'migration 缺少 oldPrefix');
  check(newValue !== undefined, 'missing_field', 'migration 缺少 newPrefix');
  const oldSubnet = network(oldValue, 'migration.oldPrefix');
  const newSubnet = network(newValue, 'migration.newPrefix');
  let renewUntil;
  if (renewValue !== undefined) {
    renewUntil = instant(renewValue, 'migration.renewUntil');
  } else if (raw.renewDays !== undefined) {
    renewUntil = at + integer(raw.renewDays, 1, 365, 'migration.renewDays') * 86_400_000;
  } else {
    const durationKey = ['renewSeconds', 'renewalSeconds', 'extendSeconds']
      .find((key) => raw[key] !== undefined);
    check(durationKey, 'missing_field', 'migration 缺少 renewUntil（或 renewSeconds/renewDays）');
    renewUntil = at + integer(raw[durationKey], 1, 31_536_000, 'migration.renewSeconds') * 1000;
  }
  check(renewUntil > at, 'renew_time', '批准续用期限必须晚于登记办理时刻');
  check(oldSubnet.key !== newSubnet.key && !overlaps(oldSubnet, newSubnet), 'migration_prefix_overlap',
    '新旧地址段必须是互不重叠的不同前缀');
  const note = raw.note == null ? null : words(raw.note, 'migration.note', 240);
  return {
    id, operator, scope, note,
    oldPrefix: oldSubnet.key, newPrefix: newSubnet.key,
    renewUntil: iso(renewUntil), renewMs: renewUntil,
    oldSubnet, newSubnet,
  };
}

function loadCase(db, id, reference) {
  code(id, 'migration.id');
  const registrations = db.operationsForSubject('migration', id)
    .filter((row) => row.at <= reference);
  const registration = registrations.at(-1);
  check(registration, 'missing_migration', '未找到该改号登记：' + id);
  const switchRow = db.operationsForSubject('migration-switch', id)
    .filter((row) => row.at <= reference).at(-1) ?? null;
  const retireRow = db.operationsForSubject('migration-retire', id)
    .filter((row) => row.at <= reference).at(-1) ?? null;
  return { registration, switchRow, retireRow, reg: registration.body.raw };
}

// ---- 证据索引（跨该 scope 经历过的全部政策版本） ----

function buildContext(db, scope, reference, known) {
  const key = scopeKey(scope);
  const events = db.scopeFacts(key, reference, known);
  const policies = new Map(db.allPolicies().map((row) => [row.id, buildPolicy(row.raw)]));
  const byPolicy = new Map();
  for (const event of events) {
    if (!byPolicy.has(event.policy)) byPolicy.set(event.policy, []);
    byPolicy.get(event.policy).push(event);
  }
  const indexes = new Map();
  for (const [policyId, list] of byPolicy) {
    const binding = policies.get(policyId)?.bindings.get(key);
    if (binding) indexes.set(policyId, eventIndex(list, binding));
  }
  const activePolicy = policyAt(db, reference, known);
  const activeBinding = getBinding(activePolicy, scope);
  return { events, indexes, activePolicy, activeBinding };
}

function prefixRecordGroups(indexes, cidr) {
  const groups = new Map();
  for (const index of indexes.values()) {
    for (const [key, records] of index.prefixes) {
      const slash = key.indexOf('/');
      const router = key.slice(0, slash);
      const prefix = key.slice(slash + 1);
      if (prefix !== cidr) continue;
      if (!groups.has(router)) groups.set(router, []);
      groups.get(router).push(...records);
    }
  }
  return groups;
}

function addressRecords(indexes, address) {
  const records = [];
  for (const index of indexes.values()) {
    const found = index.neighbors.get(address);
    if (found) records.push(...found);
  }
  return records;
}

// 不同政策版本的索引各自只保留本版本最新采集组；跨版本合并时同样只认全局最新
// 采集时刻的同批记录，更早版本的证据被后续采集取代，不能误判为同时刻冲突。
function latestCohort(records) {
  if (records.length <= 1) return records;
  const latest = Math.max(...records.map(({ event }) => event.item.captured));
  return records.filter(({ event }) => event.item.captured === latest);
}

function observedAddresses(indexes) {
  const addresses = new Set();
  for (const index of indexes.values()) {
    for (const address of index.neighbors.keys()) addresses.add(address);
  }
  return [...addresses].sort(compare);
}

// 与 readiness.prefixState 同口径，但额外保留失效时刻，供续用窗口收口使用。
function prefixTiming(rawRecords, at) {
  const records = latestCohort(rawRecords);
  const info = describe(records, at);
  const base = { evidence: info.evidence ?? [] };
  if (info.kind !== 'current') return { ...base, kind: info.kind };
  const { validSeconds, preferredSeconds } = info.value;
  const validUntil = Math.min(info.expiration, info.captured + validSeconds * 1000);
  const preferredUntil = Math.min(validUntil, info.captured + preferredSeconds * 1000);
  if (validSeconds === 0) return { ...base, kind: 'withdrawn', end: info.captured, validUntil: info.captured };
  if (validUntil <= at) return { ...base, kind: 'expired', end: validUntil, validUntil, preferredUntil };
  return {
    ...base,
    kind: preferredUntil <= at ? 'deprecated' : 'preferred',
    end: validUntil, validUntil, preferredUntil, captured: info.captured,
  };
}

const PREFIX_ORDER = ['conflict', 'preferred', 'deprecated', 'withdrawn', 'expired', 'stale'];

function assessPrefix(indexes, cidr, at) {
  const candidates = [...prefixRecordGroups(indexes, cidr).entries()]
    .map(([router, records]) => ({ router, ...prefixTiming(records, at) }));
  const kind = PREFIX_ORDER.find((name) => candidates.some((item) => item.kind === name)) ?? 'missing';
  const evidence = [...new Set(candidates.flatMap((item) => item.evidence))].sort(compare);
  // 保守口径：多路由器时取最早的实际边界作为续用上限。
  const ends = candidates.map((item) => item.end).filter((value) => Number.isFinite(value));
  const validEnd = ends.length ? Math.min(...ends) : null;
  return { kind, candidates, evidence, validEnd };
}

function neighborVerdict(indexes, address, at) {
  const records = latestCohort(addressRecords(indexes, address));
  if (!records.length) return { kind: 'missing', evidence: [] };
  const info = describe(records, at);
  if (info.kind === 'conflict') return { kind: 'conflict', evidence: info.evidence };
  if (info.kind === 'stale') {
    const expiration = Math.min(...records.map(({ event }) => event.evidenceUntil));
    return { kind: 'stale', evidence: info.evidence, until: expiration };
  }
  return { kind: 'current', evidence: info.evidence, captured: info.captured, value: info.value };
}

function isPresentClean(verdict) {
  return verdict.kind === 'current' &&
    verdict.value.assessment.violations.length === 0 &&
    verdict.value.body.state === 'present';
}

// 旧段续用窗口：实际有效期与批准续用期限取交集；提前撤回/过期即时收口。
function oldWindow(oldPrefix, reg, reference, retiredAt) {
  const renewMs = reg.renewMs ?? instant(reg.renewUntil, 'renewUntil');
  const validEnd = oldPrefix.validEnd;
  const continuationMs = validEnd === null ? renewMs : Math.min(renewMs, validEnd);
  let closure = null;
  if (oldPrefix.kind === 'withdrawn') {
    const candidate = oldPrefix.candidates.find((item) => item.kind === 'withdrawn');
    closure = { code: 'old_prefix_withdrawn', at: iso(candidate?.end ?? reference), evidence: oldPrefix.evidence };
  } else if (oldPrefix.kind === 'expired') {
    const candidate = oldPrefix.candidates.find((item) => item.kind === 'expired');
    closure = { code: 'old_prefix_expired', at: iso(candidate?.end ?? continuationMs), evidence: oldPrefix.evidence };
  } else if (oldPrefix.kind === 'stale') {
    closure = { code: 'evidence_stale', at: iso(oldPrefix.validEnd ?? reference), evidence: oldPrefix.evidence };
  } else if (oldPrefix.kind === 'conflict') {
    closure = { code: 'prefix_conflict', at: iso(reference), evidence: oldPrefix.evidence };
  } else if (validEnd !== null && reference >= continuationMs && continuationMs < renewMs) {
    closure = { code: 'old_validity_reached', at: iso(continuationMs), evidence: oldPrefix.evidence };
  }
  return { renewMs, continuationMs, closure, retiredAt };
}

function legacyTerminal(entry, verdict, window, reference, legacyActive) {
  const base = {
    address: entry.address, neighborId: entry.id ?? null, port: entry.port ?? null, mac: entry.mac ?? null,
    inSnapshot: true, evidence: verdict.evidence,
  };
  if (!legacyActive) return { ...base, state: 'registered_only', reason: 'switch_not_started' };
  if (verdict.kind === 'missing') return { ...base, state: 'missing', reason: 'no_observation' };
  if (verdict.kind === 'conflict') return { ...base, state: 'conflict', reason: 'neighbor_conflict' };
  if (verdict.kind === 'stale') return { ...base, state: 'stale', reason: 'evidence_stale', until: iso(verdict.until) };
  if (verdict.kind === 'current') {
    const { body, assessment } = verdict.value;
    if (assessment.violations.length) return { ...base, state: 'blocked', reasons: assessment.violations };
    if (body.state === 'gone') return { ...base, state: 'gone', reason: 'terminal_gone' };
  }
  if (window.retiredAt !== null && window.retiredAt <= reference) {
    return { ...base, state: 'retired', reason: 'migration_retired', retiredAt: iso(window.retiredAt) };
  }
  if (window.closure) return { ...base, state: 'closed', reason: window.closure.code, closedAt: window.closure.at };
  if (reference >= window.continuationMs) {
    return { ...base, state: 'closed', reason: 'renew_window_reached', closedAt: iso(window.continuationMs) };
  }
  return { ...base, state: 'allowed', until: iso(window.continuationMs) };
}

function newTerminal(entry, verdict, newPrefixKind) {
  const base = {
    address: entry.address, neighborId: entry.id ?? null, port: entry.port ?? null, mac: entry.mac ?? null,
    registered: Boolean(entry.id), evidence: verdict.evidence,
  };
  if (verdict.kind === 'missing') return { ...base, state: 'missing', reason: 'no_observation' };
  if (verdict.kind === 'conflict') return { ...base, state: 'conflict', reason: 'neighbor_conflict' };
  if (verdict.kind === 'stale') return { ...base, state: 'stale', reason: 'evidence_stale', until: iso(verdict.until) };
  if (verdict.kind === 'current') {
    const { body, assessment } = verdict.value;
    if (assessment.violations.length) return { ...base, state: 'blocked', reasons: assessment.violations };
    if (body.state === 'gone') return { ...base, state: 'gone', reason: 'terminal_gone' };
  }
  if (newPrefixKind === 'preferred') return { ...base, state: 'connected' };
  if (newPrefixKind === 'deprecated') return { ...base, state: 'connected_deprecated', reason: 'new_prefix_deprecated' };
  return { ...base, state: 'prefix_unavailable', reason: 'new_prefix_' + newPrefixKind };
}

function snapshotOf(binding, subnet) {
  return binding.neighbors
    .filter((entry) => contains(subnet, parseAddress(entry.address)))
    .map(({ id, address, mac, port }) => ({ id, address, mac, port }))
    .sort((left, right) => compare(left.address, right.address));
}

function lateArrivals(events, oldSubnet, retireAt) {
  if (retireAt === null) return [];
  return events
    .filter((event) => event.recorded > retireAt)
    .filter((event) => {
      if (event.item.kind === 'advertisement') {
        return event.item.body.prefixes.some((prefix) => prefix.prefix === oldSubnet.key);
      }
      if (event.item.kind === 'neighbor') {
        return contains(oldSubnet, parseAddress(event.item.body.address));
      }
      return false;
    })
    .map((event) => ({
      id: event.item.id, kind: event.item.kind, collector: event.item.collector, port: event.item.port,
      capturedAt: iso(event.item.captured), recordedAt: iso(event.recorded),
      use: 'historical_only',
    }))
    .sort((left, right) => compare(left.id, right.id));
}

// 计算某参考时刻的完整改号视图。snapshot 为开始切换时锁定的旧地址清单。
export function buildMigrationView(db, reg, scope, reference, known, { snapshot, legacyActive, retireAt }) {
  const oldSubnet = reg.oldSubnet ?? network(reg.oldPrefix);
  const newSubnet = reg.newSubnet ?? network(reg.newPrefix);
  const context = buildContext(db, scope, reference, known);
  const oldPrefix = assessPrefix(context.indexes, reg.oldPrefix, reference);
  const newPrefix = assessPrefix(context.indexes, reg.newPrefix, reference);
  const window = oldWindow(oldPrefix, reg, reference, retireAt);

  const snapshotEntries = legacyActive ? snapshot : [];
  const legacyTerminals = snapshotEntries.map((entry) =>
    legacyTerminal(entry, neighborVerdict(context.indexes, entry.address, reference), window, reference, legacyActive));

  const snapshotAddresses = new Set(snapshotEntries.map((entry) => entry.address));
  const lateTerminals = observedAddresses(context.indexes)
    .filter((address) => contains(oldSubnet, parseAddress(address)) && !snapshotAddresses.has(address))
    .map((address) => {
      const verdict = neighborVerdict(context.indexes, address, reference);
      const cleanPresent = isPresentClean(verdict);
      return {
        address, registered: context.activeBinding.neighbors.some((entry) => entry.address === address),
        evidence: verdict.evidence,
        state: legacyActive && cleanPresent ? 'late_join_denied' :
          cleanPresent ? 'observed' : verdict.kind,
        reason: legacyActive && cleanPresent ? 'not_in_switch_snapshot' : null,
      };
    })
    .sort((left, right) => compare(left.address, right.address));

  const registeredNew = context.activeBinding.neighbors
    .filter((entry) => contains(newSubnet, parseAddress(entry.address)))
    .sort((left, right) => compare(left.address, right.address));
  const newTerminals = registeredNew.map((entry) =>
    newTerminal(entry, neighborVerdict(context.indexes, entry.address, reference), newPrefix.kind));
  const registeredNewAddresses = new Set(registeredNew.map((entry) => entry.address));
  for (const address of observedAddresses(context.indexes)
    .filter((addr) => contains(newSubnet, parseAddress(addr)) && !registeredNewAddresses.has(addr))) {
    newTerminals.push(newTerminal({ address, id: null, port: null, mac: null },
      neighborVerdict(context.indexes, address, reference), newPrefix.kind));
  }
  newTerminals.sort((left, right) => compare(left.address, right.address));

  const connectedNew = newTerminals.filter((item) => item.state === 'connected' || item.state === 'connected_deprecated');
  const newAdvertisementQualified = newPrefix.kind === 'preferred' && newPrefix.candidates.some((item) =>
    item.kind === 'preferred' && item.evidence.length > 0);
  const newReady = newAdvertisementQualified &&
    newTerminals.some((item) => item.registered && item.state === 'connected');

  const summary = {
    legacySnapshot: snapshotEntries.length,
    legacyAllowed: legacyTerminals.filter((item) => item.state === 'allowed').length,
    legacyClosed: legacyTerminals.filter((item) => ['closed', 'retired'].includes(item.state)).length,
    legacyBlocked: legacyTerminals.filter((item) => ['blocked', 'conflict', 'gone', 'missing', 'stale'].includes(item.state)).length,
    lateJoinDenied: lateTerminals.filter((item) => item.state === 'late_join_denied').length,
    newPrefixKind: newPrefix.kind,
    newAdvertisementQualified,
    newRegisteredTerminals: registeredNew.length,
    newConnectedTerminals: connectedNew.length,
    newReady,
  };

  return {
    scope, reference: iso(reference), knownAt: iso(known),
    policy: context.activePolicy.id,
    old: {
      prefix: reg.oldPrefix, kind: oldPrefix.kind, evidence: oldPrefix.evidence,
      candidates: oldPrefix.candidates.map(({ router, ...rest }) => ({ router, ...rest })),
      renewUntil: iso(window.renewMs),
      validUntil: oldPrefix.validEnd === null ? null : iso(oldPrefix.validEnd),
      continuationUntil: iso(window.continuationMs),
      closure: window.closure,
      legacyTerminals,
      lateTerminals,
      lateArrivals: lateArrivals(context.events, oldSubnet, retireAt),
    },
    new: {
      prefix: reg.newPrefix, kind: newPrefix.kind, evidence: newPrefix.evidence,
      candidates: newPrefix.candidates.map(({ router, ...rest }) => ({ router, ...rest })),
      advertisementQualified: newAdvertisementQualified,
      terminals: newTerminals,
      ready: newReady,
    },
    summary,
  };
}

// ---- 办理动作 ----

export function registerMigration(db, raw, at) {
  const request = canonicalRegistration(raw, at);
  const key = scopeKey(request.scope);
  const current = policyAt(db, at, at);
  const binding = getBinding(current, request.scope);
  const oldRule = binding.prefixes.find((prefix) => prefix.cidr === request.oldPrefix);
  check(oldRule, 'old_prefix_unregistered', '旧前缀不在现行登记网段中：' + request.oldPrefix);
  check(!db.operation('migration', request.id), 'migration_exists', '改号登记编号已使用：' + request.id);
  const openCase = db.list('migration', 0, 10000).find((row) =>
    scopeKey(row.body.raw.scope) === key && !db.operation('migration-retire', row.subject));
  check(!openCase, 'migration_open',
    '该办理点已有未完成旧段退场的改号办理：' + (openCase?.subject ?? ''));
  const stored = {
    id: request.id, operator: request.operator, scope: request.scope, note: request.note,
    oldPrefix: request.oldPrefix, newPrefix: request.newPrefix, renewUntil: request.renewUntil,
  };
  const event = db.append('migration', request.id, at, { raw: stored });
  return {
    sequence: event.seq, id: request.id, phase: 'registered',
    registeredAt: iso(event.at), scope: request.scope,
    oldPrefix: request.oldPrefix, newPrefix: request.newPrefix, renewUntil: request.renewUntil,
  };
}

function switchRequest(raw) {
  shape(raw, 'migration-switch', ['id', 'operator'], ['note']);
  const id = code(raw.id, 'migration.id');
  const operator = code(raw.operator, 'migration.operator');
  const note = raw.note == null ? null : words(raw.note, 'migration-switch.note', 240);
  return { id, operator, note };
}

export function startMigration(db, raw, at) {
  const request = switchRequest(raw);
  const caseRow = db.operation('migration', request.id);
  check(caseRow, 'missing_migration', '未找到该改号登记：' + request.id);
  check(!db.operation('migration-switch', request.id), 'switch_exists', '该改号办理已经开始切换');
  check(!db.operation('migration-retire', request.id), 'migration_retired', '旧段已经退场，不能再开始切换');
  const reg = caseRow.body.raw;
  const scope = parseScope(reg.scope);
  const current = policyAt(db, at, at);
  const binding = getBinding(current, scope);
  const snapshot = snapshotOf(binding, network(reg.oldPrefix));
  const view = buildMigrationView(db, { ...reg, renewMs: instant(reg.renewUntil) }, scope, at, at,
    { snapshot, legacyActive: true, retireAt: null });
  if (!view.new.ready) {
    const reasons = [];
    if (view.new.kind === 'missing') reasons.push('new_advertisement_missing：新前缀尚无合格通告');
    else if (!view.new.advertisementQualified) reasons.push('new_advertisement_not_preferred：新前缀通告未处于优选');
    const connected = view.new.terminals.filter((item) => item.registered &&
      (item.state === 'connected' || item.state === 'connected_deprecated'));
    if (!connected.length) reasons.push('new_terminal_missing：新段尚无登记终端的合格在链观察');
    check(false, 'migration_new_prefix_unverified',
      '不能仅凭政策批准开始切换，新段证据未核验合格：' + reasons.join('；'));
  }
  const verification = {
    qualified: true,
    checkedAt: iso(at),
    new: {
      kind: view.new.kind, evidence: view.new.evidence,
      terminals: view.new.terminals
        .filter((item) => item.registered)
        .map(({ address, neighborId, state, evidence }) => ({ address, neighborId, state, evidence })),
    },
    old: { kind: view.old.kind, continuationUntil: view.old.continuationUntil, closure: view.old.closure },
  };
  const body = { raw: request, snapshot, verification };
  const event = db.append('migration-switch', request.id, at, body);
  return {
    sequence: event.seq, id: request.id, phase: 'switched', switchedAt: iso(at),
    snapshot, verification, legacyDeadline: view.old.continuationUntil,
  };
}

function retireRequest(raw) {
  shape(raw, 'migration-retire', ['id', 'operator'], ['note']);
  const id = code(raw.id, 'migration.id');
  const operator = code(raw.operator, 'migration.operator');
  const note = raw.note == null ? null : words(raw.note, 'migration-retire.note', 240);
  return { id, operator, note };
}

export function retireMigration(db, raw, at) {
  const request = retireRequest(raw);
  const caseRow = db.operation('migration', request.id);
  check(caseRow, 'missing_migration', '未找到该改号登记：' + request.id);
  check(db.operation('migration-switch', request.id), 'switch_missing', '请先办理开始切换，再完成旧段退场');
  check(!db.operation('migration-retire', request.id), 'retire_exists', '该改号办理已经完成旧段退场');
  const reg = caseRow.body.raw;
  const scope = parseScope(reg.scope);
  const view = buildMigrationView(db, { ...reg, renewMs: instant(reg.renewUntil) }, scope, at, at,
    { snapshot: db.operation('migration-switch', request.id).body.snapshot, legacyActive: true, retireAt: at });
  const event = db.append('migration-retire', request.id, at, { raw: request });
  return {
    sequence: event.seq, id: request.id, phase: 'retired', retiredAt: iso(at),
    old: { kind: view.old.kind, closure: view.old.closure, continuationUntil: view.old.continuationUntil },
    newReady: view.new.ready,
    summary: view.summary,
  };
}

export function migrationStatus(db, raw, now) {
  shape(raw, 'migration-status', ['id'], ['reference', 'knownAt']);
  const { reference, known } = queryTime(raw, now);
  const caseRecord = loadCase(db, raw.id, reference);
  const reg = caseRecord.reg;
  const { switchRow, retireRow } = caseRecord;
  const scope = parseScope(reg.scope);
  const view = buildMigrationView(db,
    { ...reg, renewMs: instant(reg.renewUntil) }, scope, reference, known, {
      snapshot: switchRow?.body.snapshot ?? [],
      legacyActive: Boolean(switchRow),
      retireAt: retireRow?.at ?? null,
    });
  return {
    id: reg.id,
    phase: retireRow ? 'retired' : switchRow ? 'switched' : 'registered',
    registration: {
      sequence: caseRecord.registration.seq, at: iso(caseRecord.registration.at),
      operator: reg.operator, note: reg.note ?? null, renewUntil: reg.renewUntil,
    },
    switch: switchRow ? {
      sequence: switchRow.seq, at: iso(switchRow.at), operator: switchRow.body.raw.operator,
      note: switchRow.body.raw.note ?? null, snapshot: switchRow.body.snapshot,
      verification: switchRow.body.verification ?? null,
    } : null,
    retirement: retireRow ? {
      sequence: retireRow.seq, at: iso(retireRow.at), operator: retireRow.body.raw.operator,
      note: retireRow.body.raw.note ?? null,
    } : null,
    ...view,
  };
}
