import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createNetworkRouteReader,
  normalizeNetworkRoute,
  parseDefaultRouteInterface,
  parseNetworkServiceOrder,
  parseScutilNwi
} from '../../pulse/daemon/network-route.mjs';

const serviceOrderDual = `An asterisk (*) denotes that a network service is disabled.
(1) iPhone USB
(Hardware Port: iPhone USB, Device: en9)

(2) Wi-Fi
(Hardware Port: Wi-Fi, Device: en0)

(3) Thunderbolt Bridge
(Hardware Port: Thunderbolt Bridge, Device: bridge0)
`;

const serviceOrderWithDisabledAndVpn = `An asterisk (*) denotes that a network service is disabled.
(1) iPhone USB
(Hardware Port: iPhone USB, Device: en9)

(2) Example VPN
(Hardware Port: com.example.vpn, Device: )

(*) Wi-Fi
(Hardware Port: Wi-Fi, Device: en0)
`;

const scutilDual = `Network information

IPv4 network interface information
     en9 : flags      : 0x7 (IPv4,IPv6,DNS)
           address    : 172.20.10.14
           reach      : 0x00000002 (Reachable)
     en0 : flags      : 0x5 (IPv4,DNS)
           address    : 10.101.1.105
           reach      : 0x00000002 (Reachable)

   REACH : flags 0x00000002 (Reachable)

IPv6 network interface information
     en9 : flags      : 0x7 (IPv4,IPv6,DNS)
           address    : 2001:db8::10
           reach      : 0x00000002 (Reachable)

Network interfaces: en9 en0
`;

const routeUsb = `   route to: default
destination: default
    gateway: 172.20.10.1
  interface: en9
`;

function dualNwi() {
  return [
    { device: 'en9', address: '172.20.10.14', reachable: true },
    { device: 'en0', address: '10.101.1.105', reachable: true }
  ];
}

test('parseNetworkServiceOrder reads ordered usb and wifi services, disabled state, and skips empty-device VPN entries', () => {
  const dual = parseNetworkServiceOrder(serviceOrderDual);
  assert.deepEqual(dual[0], {
    order: 1,
    service: 'iPhone USB',
    hardwarePort: 'iPhone USB',
    device: 'en9',
    enabled: true,
    kind: 'usb'
  });
  assert.deepEqual(dual[1], {
    order: 2,
    service: 'Wi-Fi',
    hardwarePort: 'Wi-Fi',
    device: 'en0',
    enabled: true,
    kind: 'wifi'
  });
  assert.equal(dual[2].kind, 'other');

  const mixed = parseNetworkServiceOrder(serviceOrderWithDisabledAndVpn);
  assert.equal(mixed.length, 2);
  assert.equal(mixed[0].service, 'iPhone USB');
  assert.equal(mixed[1].service, 'Wi-Fi');
  assert.equal(mixed[1].enabled, false);
  assert.equal(mixed.some((entry) => entry.service === 'Example VPN'), false);
});

test('parseScutilNwi reads only IPv4 interface entries with addresses and reachability', () => {
  assert.deepEqual(parseScutilNwi(scutilDual), [
    { device: 'en9', address: '172.20.10.14', reachable: true },
    { device: 'en0', address: '10.101.1.105', reachable: true }
  ]);
  assert.deepEqual(parseScutilNwi(''), []);
});

test('parseDefaultRouteInterface reads the default route device or null', () => {
  assert.equal(parseDefaultRouteInterface(routeUsb), 'en9');
  assert.equal(parseDefaultRouteInterface('route: writing to routing socket: not in table\n'), null);
});

test('normalizeNetworkRoute reports dual usb+wifi with usb primary and compact Phase B service data', () => {
  const result = normalizeNetworkRoute({
    services: parseNetworkServiceOrder(serviceOrderDual),
    nwi: dualNwi(),
    defaultInterface: 'en9'
  });
  assert.equal(result.status, 'usb+wifi');
  assert.equal(result.detail, 'iPhone USB (primary) + Wi-Fi');
  assert.deepEqual(result.primary, {
    service: 'iPhone USB',
    device: 'en9',
    kind: 'usb',
    address: '172.20.10.14'
  });
  assert.deepEqual(result.services, [
    {
      service: 'iPhone USB',
      device: 'en9',
      kind: 'usb',
      enabled: true,
      connected: true,
      primary: true,
      address: '172.20.10.14'
    },
    {
      service: 'Wi-Fi',
      device: 'en0',
      kind: 'wifi',
      enabled: true,
      connected: true,
      primary: false,
      address: '10.101.1.105'
    }
  ]);
  assert.deepEqual(result.usbHotspot, {
    connected: true,
    primary: true,
    service: 'iPhone USB',
    device: 'en9',
    address: '172.20.10.14'
  });
  assert.equal(result.canSwitch, false);
});

test('normalizeNetworkRoute reports dual usb+wifi with wifi primary', () => {
  const result = normalizeNetworkRoute({
    services: parseNetworkServiceOrder(serviceOrderDual),
    nwi: dualNwi(),
    defaultInterface: 'en0'
  });
  assert.equal(result.status, 'usb+wifi');
  assert.equal(result.detail, 'Wi-Fi (primary) + iPhone USB');
  assert.equal(result.primary.kind, 'wifi');
  assert.equal(result.usbHotspot.connected, true);
  assert.equal(result.usbHotspot.primary, false);
});

test('normalizeNetworkRoute reports usb-only and wifi-only states', () => {
  const services = parseNetworkServiceOrder(serviceOrderDual);
  const usbOnly = normalizeNetworkRoute({
    services,
    nwi: [{ device: 'en9', address: '172.20.10.14', reachable: true }],
    defaultInterface: 'en9'
  });
  assert.equal(usbOnly.status, 'usb');
  assert.equal(usbOnly.detail, 'iPhone USB');
  assert.equal(usbOnly.usbHotspot.connected, true);

  const wifiOnly = normalizeNetworkRoute({
    services,
    nwi: [{ device: 'en0', address: '10.101.1.105', reachable: true }],
    defaultInterface: 'en0'
  });
  assert.equal(wifiOnly.status, 'wifi');
  assert.equal(wifiOnly.detail, 'Wi-Fi');
  assert.equal(wifiOnly.usbHotspot.connected, false);
});

test('normalizeNetworkRoute treats link-local and not-reachable addresses as offline', () => {
  const result = normalizeNetworkRoute({
    services: parseNetworkServiceOrder(serviceOrderDual),
    nwi: [
      { device: 'en9', address: '169.254.10.20', reachable: true },
      { device: 'en0', address: '10.101.1.105', reachable: false }
    ],
    defaultInterface: 'en9'
  });
  assert.equal(result.status, 'offline');
  assert.equal(result.detail, 'Offline');
  assert.equal(result.primary, null);
  assert.equal(result.usbHotspot.connected, false);
  assert.equal(result.services.find((service) => service.device === 'en9').address, null);
});

test('normalizeNetworkRoute falls back to nwi order when the default route is absent', () => {
  const services = parseNetworkServiceOrder(serviceOrderDual).reverse();
  const result = normalizeNetworkRoute({
    services,
    nwi: dualNwi(),
    defaultInterface: null
  });
  assert.equal(result.status, 'usb+wifi');
  assert.equal(result.primary.device, 'en9');
  assert.equal(result.detail, 'iPhone USB (primary) + Wi-Fi');
});

test('normalizeNetworkRoute reports another connected service and returns null without services', () => {
  const result = normalizeNetworkRoute({
    services: parseNetworkServiceOrder(serviceOrderDual),
    nwi: [{ device: 'bridge0', address: '192.0.2.10', reachable: true }],
    defaultInterface: 'bridge0'
  });
  assert.equal(result.status, 'other');
  assert.equal(result.detail, 'Thunderbolt Bridge (primary)');
  assert.equal(result.services.length, 3);
  assert.equal(normalizeNetworkRoute({ services: [], nwi: [], defaultInterface: null }), null);
});

function readerCommands({ routeFails = false, onCall } = {}) {
  return async (bin, args, options) => {
    onCall?.(bin, args, options);
    if (bin === '/usr/sbin/networksetup') return { stdout: serviceOrderDual, stderr: '' };
    if (bin === '/usr/sbin/scutil') return { stdout: scutilDual, stderr: '' };
    if (bin === '/sbin/route') {
      if (routeFails) throw new Error('no default route');
      return { stdout: routeUsb, stderr: '' };
    }
    throw new Error(`unexpected command: ${bin}`);
  };
}

test('reader uses read-only parallel probes with 1s timeouts and normalizes the live shape', async () => {
  const calls = [];
  const reader = createNetworkRouteReader({
    execFileAsync: readerCommands({ onCall: (bin, args, options) => calls.push({ bin, args, timeout: options?.timeout }) })
  });
  const result = await reader.read();
  assert.equal(result.status, 'usb+wifi');
  assert.equal(result.primary.device, 'en9');
  assert.deepEqual(calls.map((call) => [call.bin, call.args]), [
    ['/usr/sbin/networksetup', ['-listnetworkserviceorder']],
    ['/usr/sbin/scutil', ['--nwi']],
    ['/sbin/route', ['-n', 'get', 'default']]
  ]);
  assert.equal(calls.every((call) => call.timeout === 1000), true);
});

test('reader treats route failure as non-fatal and falls back to nwi order', async () => {
  const reader = createNetworkRouteReader({ execFileAsync: readerCommands({ routeFails: true }) });
  const result = await reader.read();
  assert.equal(result.status, 'usb+wifi');
  assert.equal(result.primary.device, 'en9');
});

test('reader caches for the configured TTL, shares pending reads, and invalidate clears the cache', async () => {
  let currentTime = 1000;
  let networksetupCalls = 0;
  const reader = createNetworkRouteReader({
    now: () => currentTime,
    cacheTtlMs: 10000,
    execFileAsync: readerCommands({
      onCall: (bin) => {
        if (bin === '/usr/sbin/networksetup') networksetupCalls += 1;
      }
    })
  });
  const [first, second] = await Promise.all([reader.read(), reader.read()]);
  assert.equal(first, second);
  assert.equal(networksetupCalls, 1);
  await reader.read();
  assert.equal(networksetupCalls, 1);
  currentTime += 10001;
  await reader.read();
  assert.equal(networksetupCalls, 2);
  reader.invalidate();
  await reader.read();
  assert.equal(networksetupCalls, 3);
});

test('reader never throws and returns null when required probes fail', async () => {
  const reader = createNetworkRouteReader({
    execFileAsync: async () => {
      throw new Error('unavailable');
    }
  });
  assert.equal(await reader.read(), null);
});
