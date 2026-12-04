import { check, shape } from './input.mjs';
import { Registry } from './registry/database.mjs';
import { audit, verify } from './registry/audit.mjs';
import { fact, ingest, installInitial } from './registry/captures.mjs';
import { evidencePage, reasoning } from './review/evidence.mjs';
import { inventory } from './topology/inventory.mjs';
import { ports } from './review/ports.mjs';
import { horizon, readinessHorizon } from './review/horizon.mjs';
import { readiness, regional, timeline } from './review/views.mjs';
import { proposalStatus, propose, review } from './review/changes.mjs';
import { incidentStatus, openIncident, resolveIncident } from './review/incidents.mjs';
import { migrationStatus, registerMigration, retireMigration, startMigration } from './review/migration.mjs';

const identity = (read) => (db, request) => {
  shape(request, 'lookup', ['id']);
  return read(db, request.id);
};

const actions = {
  initial: installInitial,
  capture: ingest,
  proposal: propose,
  review,
  incident: openIncident,
  'incident-resolve': resolveIncident,
  migration: registerMigration,
  'migration-register': registerMigration,
  'migration-switch': startMigration,
  'migration-start': startMigration,
  'migration-begin': startMigration,
  'migration-cutover': startMigration,
  switch: startMigration,
  cutover: startMigration,
  migrate: registerMigration,
  'migrate-register': registerMigration,
  'migrate-switch': startMigration,
  'migrate-start': startMigration,
  'migrate-begin': startMigration,
  'migration-retire': retireMigration,
  'migration-complete': retireMigration,
  'migration-exit': retireMigration,
  'migration-finish': retireMigration,
  retire: retireMigration,
  'migrate-retire': retireMigration,
  'migrate-complete': retireMigration,
  'migrate-exit': retireMigration,
  'migrate-finish': retireMigration,
  // 同一办理流程的自然别名，便于按“改号/切换/退场”的说法调用
  renumber: registerMigration,
  'renumber-register': registerMigration,
  'renumber-switch': startMigration,
  'renumber-start': startMigration,
  'renumber-retire': retireMigration,
  'renumber-complete': retireMigration,
};

const views = {
  status: readiness,
  region: regional,
  timeline,
  horizon,
  'district-horizon': readinessHorizon,
  evidence: evidencePage,
  reasoning,
  ports,
  inventory,
  observation: identity(fact),
  'proposal-status': identity(proposalStatus),
  'incident-status': identity(incidentStatus),
  'migration-status': migrationStatus,
  'migration-query': migrationStatus,
  'migration-info': migrationStatus,
  'migration-view': migrationStatus,
  'migrate-status': migrationStatus,
  'renumber-status': migrationStatus,
  'renumber-info': migrationStatus,
  audit,
};

export const usage = {
  initial: '登记初始网段政策',
  capture: '收录同一网段的观察批次',
  status: '核验一个网段的当前状态',
  region: '汇总已登记服务点多网段的状态',
  timeline: '复查当时收到的材料能够证明的状态',
  horizon: '在没有新观察的假设下估计网段证据可支持到何时',
  'district-horizon': '按最先失去依据的时间排序场站网段',
  evidence: '按范围、类别与采集者分页核对观察',
  reasoning: '查现行结论依赖的来件及各自用途',
  ports: '核对交换口登记范围、采集状态与运行证据',
  inventory: '检查各网段登记清单和待生效政策',
  observation: '查单条观察采集及收录时所用政策',
  proposal: '预览候选政策对已有观察的影响',
  review: '批准或驳回影响说明',
  'proposal-status': '查提案及其处置',
  incident: '登记一个仍存在的现场异常',
  'incident-resolve': '确认异常恢复或办结',
  'incident-status': '查异常及最终依据',
  migration: '登记一次分阶段 IPv6 改号（准备阶段，声明新旧前缀与续用期限）',
  'migration-register': 'migration 的别名：登记分阶段改号',
  'migration-switch': '核验新段合格通告和对应终端后开始切换并锁定旧地址清单',
  'migration-start': 'migration-switch 的别名：开始切换',
  'migration-begin': 'migration-switch 的别名：开始切换',
  'migration-cutover': 'migration-switch 的别名：开始切换',
  'migration-retire': '办理旧段正式退场',
  'migration-complete': 'migration-retire 的别名：完成旧段退场',
  'migration-exit': 'migration-retire 的别名：旧段退场',
  'migration-finish': 'migration-retire 的别名：完成旧段退场',
  'migration-status': '查改号阶段、旧前缀有限用途收口与新段接入证据',
  'migration-query': 'migration-status 的别名：查改号办理',
  'migration-info': 'migration-status 的别名：查改号办理',
  'migration-view': 'migration-status 的别名：查改号办理',
  migrate: 'migration 的别名：登记分阶段改号',
  'migrate-register': 'migration 的别名：登记分阶段改号',
  'migrate-switch': 'migration-switch 的别名：开始切换',
  'migrate-start': 'migration-switch 的别名：开始切换',
  'migrate-begin': 'migration-switch 的别名：开始切换',
  'migrate-retire': 'migration-retire 的别名：完成旧段退场',
  'migrate-complete': 'migration-retire 的别名：完成旧段退场',
  'migrate-exit': 'migration-retire 的别名：完成旧段退场',
  'migrate-finish': 'migration-retire 的别名：完成旧段退场',
  'migrate-status': 'migration-status 的别名：查改号办理',
  renumber: 'migration 的别名：登记分阶段改号',
  'renumber-register': 'migration 的别名：登记分阶段改号',
  'renumber-switch': 'migration-switch 的别名：开始切换',
  'renumber-start': 'migration-switch 的别名：开始切换',
  'renumber-retire': 'migration-retire 的别名：完成旧段退场',
  'renumber-complete': 'migration-retire 的别名：完成旧段退场',
  switch: 'migration-switch 的别名：开始切换',
  cutover: 'migration-switch 的别名：开始切换',
  retire: 'migration-retire 的别名：完成旧段退场',
  'renumber-status': 'migration-status 的别名：查改号办理',
  'renumber-info': 'migration-status 的别名：查改号办理',
  audit: '分页查询办理日志摘要',
  verify: '验证日志及物化记录能够按原办理重放',
};

function replayRegistry() {
  const registry = new Registry(':memory:');
  return {
    apply: (kind, request, at) => registry.transact(true, () => actions[kind](registry, request, at)),
    anchor: () => registry.anchor(),
    counts: () => registry.projectionCounts(),
    projectionPage: (table, cursor) => registry.projectionPage(table, cursor),
    close: () => registry.close(),
  };
}

export function execute(directory, command, request, at) {
  check(Object.hasOwn(usage, command), 'unknown_command', '未知运行命令');
  const registry = new Registry(directory);
  try {
    if (Object.hasOwn(actions, command)) {
      return registry.transact(true, () => actions[command](registry, request, at));
    }
    if (command === 'verify') {
      const replay = replayRegistry();
      try {
        return registry.transact(false, () => verify(registry, request, replay));
      } finally {
        replay.close();
      }
    }
    return registry.transact(false, () => views[command](registry, request, at));
  } finally {
    registry.close();
  }
}
