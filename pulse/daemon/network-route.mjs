import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const defaultExecFileAsync = promisify(execFile);

function serviceKind(service, hardwarePort) {
  const values = [service, hardwarePort].map((value) => String(value ?? '').trim());
  if (values.some((value) => /iphone\s*usb/i.test(value))) return 'usb';
  if (values.some((value) => /^wi-?fi$/i.test(value))) return 'wifi';
  return 'other';
}

export function parseNetworkServiceOrder(stdout) {
  const entries = [];
  let current = null;
  let sequence = 0;
  for (const rawLine of String(stdout ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    const serviceMatch = /^\((\d+|\*)\)\s+(.+?)\s*$/.exec(line);
    if (serviceMatch) {
      sequence += 1;
      const numbered = Number(serviceMatch[1]);
      current = {
        order: Number.isInteger(numbered) ? numbered : sequence,
        service: serviceMatch[2].trim(),
        hardwarePort: null,
        device: null,
        enabled: serviceMatch[1] !== '*'
      };
      continue;
    }
    const hardwareMatch = /^\(Hardware Port:\s*(.*),\s*Device:\s*([^)]*)\)\s*$/.exec(line);
    if (!hardwareMatch || !current) continue;
    const hardwarePort = hardwareMatch[1].trim();
    const device = hardwareMatch[2].trim();
    if (device) {
      entries.push({
        order: current.order,
        service: current.service,
        hardwarePort,
        device,
        enabled: current.enabled,
        kind: serviceKind(current.service, hardwarePort)
      });
    }
    current = null;
  }
  return entries;
}

export function parseScutilNwi(stdout) {
  const entries = [];
  let inIpv4 = false;
  let current = null;

  function finish() {
    if (!current) return;
    entries.push(current);
    current = null;
  }

  for (const rawLine of String(stdout ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (/^IPv4 network interface information/i.test(line)) {
      inIpv4 = true;
      current = null;
      continue;
    }
    if (/^IPv6 network interface information/i.test(line)) {
      finish();
      inIpv4 = false;
      continue;
    }
    if (!inIpv4) continue;
    const deviceMatch = /^(\S+)\s*:\s*flags\s*:/i.exec(line);
    if (deviceMatch) {
      finish();
      current = { device: deviceMatch[1], address: null, reachable: false };
      continue;
    }
    if (!current) continue;
    const addressMatch = /^address\s*:\s*(\S+)/i.exec(line);
    if (addressMatch) {
      current.address = addressMatch[1];
      continue;
    }
    const reachMatch = /^reach\s*:\s*(.+)$/i.exec(line);
    if (reachMatch) {
      current.reachable = /\breachable\b/i.test(reachMatch[1]) && !/\bnot\s+reachable\b/i.test(reachMatch[1]);
    }
  }
  finish();
  return entries;
}

export function parseDefaultRouteInterface(stdout) {
  const match = /^\s*interface\s*:\s*(\S+)\s*$/im.exec(String(stdout ?? ''));
  return match ? match[1] : null;
}

function usableAddress(address) {
  if (typeof address !== 'string' || address.trim() === '') return false;
  const value = address.trim();
  if (/^169\.254\./.test(value)) return false;
  if (/^fe80:/i.test(value)) return false;
  return true;
}

function normalizeNwiEntries(nwi) {
  const source = Array.isArray(nwi)
    ? nwi
    : Object.entries(nwi && typeof nwi === 'object' ? nwi : {}).map(([device, value]) => ({ device, ...(value && typeof value === 'object' ? value : {}) }));
  return source
    .filter((entry) => entry && typeof entry === 'object' && typeof entry.device === 'string' && entry.device.length > 0)
    .map((entry) => ({
      device: entry.device,
      address: typeof entry.address === 'string' && entry.address.trim() ? entry.address.trim() : null,
      reachable: entry.reachable === true
    }));
}

function compactService(service) {
  return {
    service: service.service,
    device: service.device,
    kind: service.kind,
    enabled: service.enabled,
    connected: service.connected,
    primary: service.primary,
    address: service.address
  };
}

export function normalizeNetworkRoute({ services, nwi, defaultInterface } = {}) {
  if (!Array.isArray(services) || services.length === 0) return null;
  const nwiEntries = normalizeNwiEntries(nwi);
  const nwiByDevice = new Map(nwiEntries.map((entry) => [entry.device, entry]));
  const enriched = [];
  for (const item of services) {
    if (!item || typeof item.service !== 'string' || typeof item.device !== 'string' || item.device.length === 0) continue;
    const hardwarePort = typeof item.hardwarePort === 'string' ? item.hardwarePort : null;
    const kind = ['usb', 'wifi', 'other'].includes(item.kind) ? item.kind : serviceKind(item.service, hardwarePort);
    const nwiEntry = nwiByDevice.get(item.device) ?? null;
    const address = nwiEntry && usableAddress(nwiEntry.address) ? nwiEntry.address.trim() : null;
    const enabled = item.enabled !== false;
    enriched.push({
      service: item.service,
      device: item.device,
      kind,
      enabled,
      connected: enabled && nwiEntry?.reachable === true && address !== null,
      primary: false,
      address
    });
  }
  if (enriched.length === 0) return null;

  const connectedDevices = new Set(enriched.filter((service) => service.connected).map((service) => service.device));
  const requestedDefault = typeof defaultInterface === 'string' && defaultInterface.trim() ? defaultInterface.trim() : null;
  let resolvedPrimaryDevice = requestedDefault && connectedDevices.has(requestedDefault) ? requestedDefault : null;
  if (!resolvedPrimaryDevice) {
    for (const entry of nwiEntries) {
      if (!connectedDevices.has(entry.device)) continue;
      resolvedPrimaryDevice = entry.device;
      break;
    }
  }
  if (!resolvedPrimaryDevice) resolvedPrimaryDevice = enriched.find((service) => service.connected)?.device ?? null;
  if (resolvedPrimaryDevice) {
    for (const service of enriched) service.primary = service.device === resolvedPrimaryDevice;
  }

  const primaryService = enriched.find((service) => service.primary) ?? null;
  const connectedUsb = enriched.filter((service) => service.kind === 'usb' && service.connected);
  const connectedWifi = enriched.filter((service) => service.kind === 'wifi' && service.connected);
  const usbConnected = connectedUsb.length > 0;
  const wifiConnected = connectedWifi.length > 0;
  const connected = enriched.filter((service) => service.connected);

  let status = 'offline';
  if (usbConnected && wifiConnected) status = 'usb+wifi';
  else if (usbConnected) status = 'usb';
  else if (wifiConnected) status = 'wifi';
  else if (connected.length > 0) status = 'other';

  const firstUsb = connectedUsb.find((service) => service.primary) ?? connectedUsb[0] ?? enriched.find((service) => service.kind === 'usb') ?? null;
  const firstWifi = connectedWifi.find((service) => service.primary) ?? connectedWifi[0] ?? enriched.find((service) => service.kind === 'wifi') ?? null;
  let detail = 'Offline';
  if (status === 'usb+wifi') {
    const usbName = firstUsb?.service ?? 'iPhone USB';
    const wifiName = firstWifi?.service ?? 'Wi-Fi';
    if (primaryService?.kind === 'usb') detail = `${usbName} (primary) + ${wifiName}`;
    else if (primaryService?.kind === 'wifi') detail = `${wifiName} (primary) + ${usbName}`;
    else detail = `${usbName} + ${wifiName}`;
  } else if (status === 'usb') {
    detail = firstUsb?.service ?? 'iPhone USB';
  } else if (status === 'wifi') {
    detail = firstWifi?.service ?? 'Wi-Fi';
  } else if (status === 'other') {
    detail = connected.map((service) => service.primary ? `${service.service} (primary)` : service.service).join(' + ');
  }

  return {
    status,
    detail,
    primary: primaryService
      ? {
          service: primaryService.service,
          device: primaryService.device,
          kind: primaryService.kind,
          address: primaryService.address
        }
      : null,
    services: enriched
      .filter((service) => service.kind === 'usb' || service.kind === 'wifi' || service.connected)
      .map(compactService),
    usbHotspot: {
      connected: usbConnected,
      primary: connectedUsb.some((service) => service.primary),
      service: firstUsb?.service ?? null,
      device: firstUsb?.device ?? null,
      address: firstUsb?.connected ? firstUsb.address : null
    },
    canSwitch: false
  };
}

function timeMs(now) {
  const value = now();
  if (value instanceof Date) return value.getTime();
  const number = Number(value);
  return Number.isFinite(number) ? number : Date.now();
}

async function runCommand(execFileAsync, bin, args) {
  try {
    const result = await execFileAsync(bin, args, {
      timeout: 1000,
      maxBuffer: 256 * 1024
    });
    return { ok: true, stdout: String(result?.stdout ?? '') };
  } catch (err) {
    return { ok: false, stdout: String(err?.stdout ?? '') };
  }
}

export function createNetworkRouteReader({
  execFileAsync = defaultExecFileAsync,
  now = Date.now,
  cacheTtlMs = 10000
} = {}) {
  let cached = null;
  let pending = null;

  async function detect() {
    try {
      const [serviceOrder, nwi, route] = await Promise.all([
        runCommand(execFileAsync, '/usr/sbin/networksetup', ['-listnetworkserviceorder']),
        runCommand(execFileAsync, '/usr/sbin/scutil', ['--nwi']),
        runCommand(execFileAsync, '/sbin/route', ['-n', 'get', 'default'])
      ]);
      if (!serviceOrder.ok || !nwi.ok) return null;
      return normalizeNetworkRoute({
        services: parseNetworkServiceOrder(serviceOrder.stdout),
        nwi: parseScutilNwi(nwi.stdout),
        defaultInterface: parseDefaultRouteInterface(route.stdout)
      });
    } catch {
      return null;
    }
  }

  function read() {
    const at = timeMs(now);
    if (cached && at - cached.at < cacheTtlMs) return Promise.resolve(cached.value);
    if (pending) return pending;
    pending = detect()
      .then((value) => {
        cached = { at: timeMs(now), value };
        return value;
      })
      .catch(() => {
        cached = { at: timeMs(now), value: null };
        return null;
      })
      .finally(() => {
        pending = null;
      });
    return pending;
  }

  function invalidate() {
    cached = null;
  }

  return { read, invalidate };
}
