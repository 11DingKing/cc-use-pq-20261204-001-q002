const origin = Date.parse('2026-12-01T10:00:00.000Z');
export const at = (seconds) => origin + seconds * 1000;
export const stamp = (seconds) => new Date(at(seconds)).toISOString();
export const main = { site: 'town-east', segment: 'counter' };
export const annex = { site: 'town-west', segment: 'counter' };
export const primary = '2001:db8:10::/64';
export const secondary = '2001:db8:20::/64';
export const terminal = '2001:db8:10::20';
export const gatewayMAC = '02:00:00:00:00:01';
export const terminalMAC = '02:00:00:00:00:20';
export const unknownMAC = '02:00:00:00:00:77';

function lane(
  router, gateway, link, prefix, device, deviceAddress, access,
) {
  return {
    id: 'counter', requireDefault: true, heartbeatSeconds: 45,
    prefixes: [{ cidr: prefix, autonomous: true, required: true }],
    routers: [{ id: router, port: 'uplink', address: link, mac: gateway, default: true, prefixes: [prefix] }],
    collectors: [
      { id: 'mirror', ports: ['uplink', 'terminal'], kinds: ['advertisement', 'neighbor', 'heartbeat'], maxAgeSeconds: 120 },
      { id: 'reviewer', ports: ['uplink', 'terminal'], kinds: ['advertisement', 'neighbor', 'heartbeat'], maxAgeSeconds: 120 },
    ],
    neighbors: [{ id: device, address: deviceAddress, mac: access, port: 'terminal', required: true }],
  };
}

export function policy(revision = 'base', from = 0) {
  return {
    id: revision, activeFrom: stamp(from),
    sites: [
      { id: 'town-east', segments: [lane('gateway', gatewayMAC, 'fe80::1', primary, 'console', terminal, terminalMAC)] },
      { id: 'town-west', segments: [lane('gateway', gatewayMAC, 'fe80::1', secondary, 'console', '2001:db8:20::20', terminalMAC)] },
    ],
  };
}

export function prefix(properties = {}) {
  return { prefix: primary, validSeconds: 100, preferredSeconds: 60, autonomous: true, onLink: true, ...properties };
}

function assembly(id, second, port, kind, body, meta) {
  return { id, collector: 'mirror', port, kind, capturedAt: stamp(second), body, ...meta };
}

export function router(id, second, body = {}, meta = {}) {
  return assembly(id, second, 'uplink', 'advertisement', {
    source: 'fe80::1', mac: gatewayMAC, hopLimit: 255, routerSeconds: 60, preference: 'medium',
    prefixes: [prefix()], ...body,
  }, meta);
}

export function neighbor(id, second, body = {}, meta = {}) {
  return assembly(id, second, 'terminal', 'neighbor', {
    address: terminal, mac: terminalMAC, state: 'present', ...body,
  }, meta);
}

export function heartbeat(id, second, body = {}, meta = {}) {
  return assembly(id, second, 'uplink', 'heartbeat', {
    healthy: true, sequence: second+1, ...body,
  }, meta);
}

export function packet(id, entries, scope = main) {
  return { id, scope, entries };
}

export function ready(id, timestamp) {
  return packet(id, [router(id+'-router', timestamp), neighbor(id+'-neighbor', timestamp),
    heartbeat(id+'-heartbeat', timestamp)]);
}

// ---- 分阶段改号演练专用合成材料（文档专用地址） ----

export const newPrefix = '2001:db8:30::/64';
export const kioskA = '2001:db8:30::30';
export const kioskB = '2001:db8:30::31';
export const kioskMAC_A = '02:00:00:00:00:30';
export const kioskMAC_B = '02:00:00:00:00:31';
export const lateOld = '2001:db8:10::99';
export const lateOldMAC = '02:00:00:00:00:99';

export function stationNeighbor(id, second, port, address, mac, state = 'present') {
  return assembly(id, second, port, 'neighbor', { address, mac, state });
}

// 安装新地址段后的政策：同一办理点同时登记旧段与新段，
// 同一网关获准通告两个前缀；柜面 console 仍在旧段，两台自助终端落在新段 kiosk 口。
export function renumberPolicy(revision = 'renumber', from = 10) {
  return {
    id: revision,
    activeFrom: stamp(from),
    sites: [
      {
        id: 'town-east',
        segments: [{
          id: 'counter', requireDefault: true, heartbeatSeconds: 45,
          prefixes: [
            { cidr: primary, autonomous: true, required: true },
            { cidr: newPrefix, autonomous: true, required: true },
          ],
          routers: [{
            id: 'gateway', port: 'uplink', address: 'fe80::1', mac: gatewayMAC, default: true,
            prefixes: [primary, newPrefix],
          }],
          collectors: [
            { id: 'mirror', ports: ['uplink', 'terminal', 'kiosk'],
              kinds: ['advertisement', 'neighbor', 'heartbeat'], maxAgeSeconds: 120 },
            { id: 'reviewer', ports: ['uplink', 'terminal', 'kiosk'],
              kinds: ['advertisement', 'neighbor', 'heartbeat'], maxAgeSeconds: 120 },
          ],
          neighbors: [
            { id: 'console', port: 'terminal', address: terminal, mac: terminalMAC, required: true },
            { id: 'kiosk-a', port: 'kiosk', address: kioskA, mac: kioskMAC_A, required: true },
            { id: 'kiosk-b', port: 'kiosk', address: kioskB, mac: kioskMAC_B, required: true },
          ],
        }],
      },
      { id: 'town-west', segments: [lane('gateway', gatewayMAC, 'fe80::1', secondary, 'console',
        '2001:db8:20::20', terminalMAC)] },
    ],
  };
}

export function migrationRequest(overrides = {}) {
  return {
    id: 'mig-east', operator: 'planner', scope: main,
    oldPrefix: primary, newPrefix, renewUntil: stamp(400),
    note: '柜面在办业务在批准窗口内续用旧地址；新报到自助终端全部落入新段',
    ...overrides,
  };
}
