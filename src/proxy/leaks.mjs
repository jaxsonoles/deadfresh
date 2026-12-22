// Detect outbound connections that bypassed the proxy (Linux only, via /proc).
import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * Walk the process tree under rootPid and report established TCP connections to
 * non-loopback addresses, i.e. traffic that did not go through the proxy.
 * @param {number} rootPid
 * @param {number[]} [proxyPorts]
 * @returns {Promise<{pid:number, command:string, remote:string}[]>}
 */
export async function findLeaks(rootPid, proxyPorts = []) {
  if (process.platform !== 'linux' || !rootPid) return [];
  try {
    const pids = await processTree(rootPid);
    const ports = new Set((proxyPorts || []).map(Number));
    /** @type {{pid:number, command:string, remote:string}[]} */
    const out = [];
    const seen = new Set();
    for (const pid of pids) {
      const inodes = await socketInodes(pid);
      if (!inodes.size) continue;
      const conns = await tcpTable(pid);
      for (const c of conns) {
        if (!inodes.has(c.inode) || c.state !== '01') continue;
        if (isLoopback(c.remoteIp) || ports.has(c.remotePort)) continue;
        const remote = c.remoteIp.includes(':') ? `[${c.remoteIp}]:${c.remotePort}` : `${c.remoteIp}:${c.remotePort}`;
        const k = `${pid}|${remote}|${c.inode}`;
        if (seen.has(k)) continue;
        seen.add(k);
        out.push({ pid, command: await commandOf(pid), remote });
      }
    }
    return out;
  } catch {
    return [];
  }
}

async function processTree(rootPid) {
  /** @type {Map<number, number[]>} */
  const children = new Map();
  let entries = [];
  try { entries = await fs.readdir('/proc'); } catch { return [rootPid]; }
  await Promise.all(entries.filter((e) => /^\d+$/.test(e)).map(async (e) => {
    try {
      const stat = await fs.readFile(`/proc/${e}/stat`, 'utf8');
      const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      const ppid = Number(rest[1]);
      if (!children.has(ppid)) children.set(ppid, []);
      children.get(ppid).push(Number(e));
    } catch {}
  }));
  const result = [];
  const queue = [Number(rootPid)];
  const seen = new Set();
  while (queue.length) {
    const p = queue.shift();
    if (seen.has(p)) continue;
    seen.add(p);
    result.push(p);
    for (const c of children.get(p) || []) queue.push(c);
  }
  return result;
}

async function socketInodes(pid) {
  const set = new Set();
  let fds = [];
  try { fds = await fs.readdir(`/proc/${pid}/fd`); } catch { return set; }
  await Promise.all(fds.map(async (fd) => {
    try {
      const l = await fs.readlink(path.join(`/proc/${pid}/fd`, fd));
      const m = /^socket:\[(\d+)\]$/.exec(l);
      if (m) set.add(m[1]);
    } catch {}
  }));
  return set;
}

async function tcpTable(pid) {
  const rows = [];
  for (const f of ['tcp', 'tcp6']) {
    let txt = '';
    try { txt = await fs.readFile(`/proc/${pid}/net/${f}`, 'utf8'); } catch { continue; }
    for (const line of txt.split('\n').slice(1)) {
      const cols = line.trim().split(/\s+/);
      if (cols.length < 10) continue;
      const [rip, rport] = cols[2].split(':');
      rows.push({ remoteIp: hexToIp(rip), remotePort: parseInt(rport, 16), state: cols[3], inode: cols[9] });
    }
  }
  return rows;
}

/** @param {string} hex */
export function hexToIp(hex) {
  if (hex.length === 8) {
    const b = Buffer.from(hex, 'hex');
    return `${b[3]}.${b[2]}.${b[1]}.${b[0]}`;
  }
  const words = [];
  for (let i = 0; i < 32; i += 8) {
    const b = Buffer.from(hex.slice(i, i + 8), 'hex');
    words.push(Buffer.from([b[3], b[2], b[1], b[0]]));
  }
  const buf = Buffer.concat(words);
  // IPv4-mapped
  if (buf.subarray(0, 10).every((x) => x === 0) && buf[10] === 0xff && buf[11] === 0xff) {
    return `${buf[12]}.${buf[13]}.${buf[14]}.${buf[15]}`;
  }
  const parts = [];
  for (let i = 0; i < 16; i += 2) parts.push(buf.readUInt16BE(i).toString(16));
  return parts.join(':').replace(/(^|:)0(:0)+(:|$)/, '::').replace(/:{3,}/, '::');
}

/** @param {string} ip */
function isLoopback(ip) {
  return ip.startsWith('127.') || ip === '0.0.0.0' || ip === '::1' || ip === '::' || /^0(:0){7}$/.test(ip) || /^0(:0){6}:1$/.test(ip);
}

async function commandOf(pid) {
  try {
    const raw = await fs.readFile(`/proc/${pid}/cmdline`, 'utf8');
    const argv = raw.split('\0').filter(Boolean);
    // first two argv entries only, basenames: enough to identify, unlikely to carry secrets
    return argv.slice(0, 2).map((a) => (a.startsWith('-') ? a : path.basename(a))).join(' ').slice(0, 120);
  } catch {
    try { return (await fs.readFile(`/proc/${pid}/comm`, 'utf8')).trim(); } catch { return ''; }
  }
}
