'use strict';

// Conductor adapter: a robot's limb controllers (central-pattern-generator fleet).
//
// The hierarchy is brain → limb controller → joint oscillator. Conductor is the BRAIN layer
// only: it reads each limb controller's trail about once a second and sends slow, low-dimensional
// commands (gait frequency, amplitude, halt). The oscillators that generate the rhythm run inside
// the controller at their own rate — Conductor is never in the real-time loop.
//
// Convention, mirroring the other file-trail adapters: each limb controller writes
//   ~/.fleet/robots/<robot>.<limb>/events.jsonl
// one JSON record per line, type ∈
//   state     { mode: run|halt|estop, freq, amp, sync, joints:[{n,q,tau,temp,err}] }
//   cmd       a brain command the controller applied
//   clamp     the controller clamped a command to its own limits  { field, asked, applied }
//   reject    the controller refused a command                    { cmd, reason }
//   fault     the controller e-stopped the limb on its own        { joint, reason, temp }
// and meta.json gives { robot, limb, role, joints[], limits:{freqMax, ampMax, tempMax} }.
// One row per limb controller; its joints ride along on the row (33 DoF = 8 rows, not 33).
//
// Control is typed and numeric, not prose: `set-gait` is range-checked against the controller's
// declared limits HERE and refused if out of range (the controller clamps too — two layers).
// `halt` is always safe and may be broadcast (the body-wide stop). `resume` re-energises motors,
// so it is the destructive one: per-limb, confirm token required, never broadcast.

const path = require('path');
const ft = require('./_filetrail');
const { clip } = require('../util');

const KIND = 'robots';
const LIVE_SECONDS = 10;      // a controller is live if it reported within this window
const SAT_TAU = 0.95;         // peak torque fraction at/above this = saturated
const DESYNC = 0.8;           // phase coherence below this = the limb has lost its rhythm
const RING = 12;

const LIMB_TITLES = {
  neck: 'Neck', waist: 'Waist', 'l-arm': 'Left arm', 'r-arm': 'Right arm',
  'l-hand': 'Left hand', 'r-hand': 'Right hand', 'l-leg': 'Left leg', 'r-leg': 'Right leg',
};

function describe(ev) {
  switch (ev.type) {
    case 'cmd': return ev.cmd === 'set-gait' ? `brain: set-gait ${ev.freq} Hz · amp ${ev.amp}` : `brain: ${ev.cmd}`;
    case 'clamp': return `controller clamped ${ev.field} ${ev.asked} → ${ev.applied}`;
    case 'reject': return clip(`controller refused ${ev.cmd}: ${ev.reason || ''}`, 80);
    case 'fault': return clip(`fault ${ev.joint}: ${ev.reason}${ev.temp != null ? ' ' + Math.round(ev.temp) + '°C' : ''} — e-stopped`, 80);
    default: return clip(ev.type || 'event', 80);
  }
}

function listLimbs() { return ft.listUnits(KIND); }
function discover() { return ft.discover(KIND); }

function liveness(handles, opts = {}) {
  return ft.liveness(handles, (opts.liveSeconds || LIVE_SECONDS) * 1000);
}

async function parse(handle) {
  const dir = path.dirname(handle);
  const unit = ft.unitName(handle);
  if (!ft.safeName(unit)) return null;
  const meta = ft.readMeta(dir);
  const dot = unit.indexOf('.');
  const robot = meta.robot || (dot > 0 ? unit.slice(0, dot) : unit);
  const limb = meta.limb || (dot > 0 ? unit.slice(dot + 1) : unit);

  const s = { lastTs: 0, state: null, fault: null, recent: [] };
  await ft.streamEvents(handle, (ev, t) => {
    if (!isNaN(t) && t > s.lastTs) s.lastTs = t;
    if (ev.type === 'state') { s.state = ev; return; }
    if (ev.type === 'fault') s.fault = ev;
    if (ev.type === 'cmd' && ev.cmd === 'resume') s.fault = null;   // a resume the controller applied clears it
    s.recent.push({ actor: ev.type === 'cmd' ? 'brain' : 'controller', kind: ev.type, summary: describe(ev), ts: isNaN(t) ? 0 : t });
    if (s.recent.length > RING) s.recent.shift();
  });
  if (!s.state) return null;                                        // no telemetry yet

  const joints = Array.isArray(s.state.joints) ? s.state.joints : [];
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const tauPeak = joints.reduce((m, j) => Math.max(m, num(j.tau)), 0);
  const tempPeak = joints.reduce((m, j) => Math.max(m, num(j.temp)), 0);
  const errPeak = joints.reduce((m, j) => Math.max(m, num(j.err)), 0);
  const hottest = joints.reduce((a, j) => (!a || num(j.temp) > num(a.temp) ? j : a), null);
  const mode = s.state.mode || 'run';
  const sync = num(s.state.sync);
  const fault = mode === 'estop';
  const saturated = mode === 'run' && tauPeak >= SAT_TAU;
  const desync = mode === 'run' && joints.length > 1 && sync < DESYNC;
  const halted = mode === 'halt';

  const context = [
    robot,
    `${joints.length} DoF`,
    mode === 'run' ? `${num(s.state.freq)} Hz` : mode,
    joints.length > 1 ? `sync ${sync.toFixed(2)}` : null,
    `τ ${Math.round(tauPeak * 100)}%`,
    `${Math.round(tempPeak)}°C`,
  ].filter(Boolean);

  let lastAction;
  if (fault) lastAction = '⚠ ' + (s.fault ? describe(s.fault) : 'e-stopped by controller');
  else if (saturated) lastAction = `⚠ torque saturated (${Math.round(tauPeak * 100)}%) — tracking error ${errPeak.toFixed(2)} rad`;
  else if (desync) lastAction = `⚠ lost rhythm — phase coherence ${sync.toFixed(2)}`;
  else if (halted) lastAction = 'halted by brain';
  else lastAction = `gait ${num(s.state.freq)} Hz · amp ${num(s.state.amp)}`;

  return {
    id: unit,
    shortId: limb,
    label: `${robot} · ${limb}`,
    title: LIMB_TITLES[limb] || limb,
    intent: meta.role || null,
    context,
    recent: s.recent,
    lastAction,
    lastActivityTs: s.lastTs,
    statusInputs: { lastActivityTs: s.lastTs, fault, saturated, desync, halted },
    // --- robot passthrough ---
    robot, limb, mode, dof: joints.length, freq: num(s.state.freq), amp: num(s.state.amp),
    sync, tauPeak, tempPeak, errPeak, hottestJoint: hottest ? hottest.n : null, joints,
    limits: meta.limits || null,
  };
}

function status(rec, ctx) {
  const si = rec.statusInputs || {};
  if (si.fault) return 'fault';
  if (si.saturated) return 'saturated';
  if (si.desync) return 'desync';
  if (!(ctx && ctx.live)) return 'idle';      // a silent controller is unknown, not "halted"
  if (si.halted) return 'halted';
  return 'active';
}

const statuses = [
  { key: 'fault', title: 'FAULT', word: 'fault', color: 'red' },
  { key: 'saturated', title: 'SATURATED', word: 'saturated', color: 'amber' },
  { key: 'desync', title: 'DESYNC', word: 'desync', color: 'amber' },
  { key: 'halted', title: 'HALTED', word: 'halted', color: 'dim' },
  { key: 'active', title: 'TRACKING', word: 'tracking', color: 'green' },
  { key: 'idle', title: 'SILENT', word: 'silent', color: 'dim' },
];

// ---------------------------------------------------------------------------
// Control — the typed gate.
// ---------------------------------------------------------------------------
const CAPS = ['set-gait', 'halt', 'resume'];
const DESTRUCTIVE = new Set(['resume']);
const DEFAULT_LIMITS = { freqMax: 2.0, ampMax: 1.0 };

// Range-check a set-gait against the controller's declared limits. Returns an error string or
// null. Out-of-range is REFUSED, not clamped: the brain should learn the limit, not lean on it.
function checkGait(command, limits) {
  const lim = { ...DEFAULT_LIMITS, ...(limits || {}) };
  if (command.freq == null && command.amp == null) return 'set-gait needs freq and/or amp';
  for (const [key, max, unit] of [['freq', lim.freqMax, ' Hz'], ['amp', lim.ampMax, '']]) {
    if (command[key] == null) continue;
    const v = command[key];
    if (typeof v !== 'number' || !Number.isFinite(v)) return `${key} must be a finite number`;
    if (v < 0 || v > max) return `${key} ${v}${unit} outside limit 0–${max}${unit}`;
  }
  return null;
}

function send(target, command = {}) {
  if (!ft.safeName(target)) return { ok: false, error: `invalid name "${target}"` };
  let cmd = command;
  if (command.cmd === 'set-gait') {
    const limits = ft.readMeta(path.join(ft.kindDir(KIND), target)).limits;
    const err = checkGait(command, limits);
    if (err) return { ok: false, error: `gate: ${err}` };
    cmd = { cmd: 'set-gait' };                                       // pass only the typed fields
    if (command.freq != null) cmd.freq = command.freq;
    if (command.amp != null) cmd.amp = command.amp;
  } else if (command.cmd === 'halt' || command.cmd === 'resume') {
    cmd = { cmd: command.cmd, confirm: command.confirm };
  }
  const r = ft.writeControl(KIND, target, cmd, { caps: CAPS, destructive: DESTRUCTIVE });
  if (!r.ok) return { ok: false, error: r.error };
  return { ok: true, limb: r.unit, command: r.command };
}

const control = {
  capabilities: CAPS,
  destructive: Array.from(DESTRUCTIVE),
  broadcastUi: { cmd: 'halt', label: '🛑 Halt all limbs', danger: true },
  send,
  // Only `halt` is broadcast: stopping everything is the one body-wide command that is always
  // safe. Gait is sent to one controller (it is body-wide inside the CPG); resume is per-limb.
  broadcast(command = {}) {
    if (command.cmd !== 'halt') return { ok: false, error: `"${command.cmd}" cannot be broadcast — only halt is body-wide` };
    return ft.broadcast(KIND, { cmd: 'halt' }, { caps: CAPS, destructive: DESTRUCTIVE });
  },
};

module.exports = { discover, liveness, parse, status, statuses, control, checkGait, listLimbs, fleetRoot: ft.fleetRoot };
