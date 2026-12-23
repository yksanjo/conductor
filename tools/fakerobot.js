#!/usr/bin/env node
'use strict';

// fakerobot — a 33-DoF humanoid driven by a central pattern generator (CPG): one phase
// oscillator per joint, grouped into 8 limb controllers. It is the "spinal cord" the robot-cpg
// adapter supervises. Each limb controller writes its own trail at
//   ~/.fleet/robots/<robot>.<limb>/events.jsonl      (+ meta.json)
// and, in --run mode, polls a sibling control.jsonl for the brain's slow commands.
//
//   node tools/fakerobot.js <robot> [--scenario healthy|saturated|desync|fault|halted|stale]
//                                   [--limb l-leg]      # which limb the scenario hits
//                                   [--dir <fleet-root>] [--now <ms-epoch>]
//   node tools/fakerobot.js <robot> --run [--seconds N]  # live: integrate in real time
//
// The model, per joint i:
//   dθi/dt = 2π·f·detune_i + K·sin(θlead − θi + φi)        (Kuramoto phase coupling)
//   q_i    = range · amp · sin(θi)                         (joint target)
// Limb leads couple to each other with fixed offsets (legs anti-phase, arms opposite legs), so
// the brain steers the whole body with two numbers — frequency and amplitude — and the
// oscillators do the rhythm. Torque, temperature and tracking error are a crude load model, NOT
// physics: this proves the supervisory plumbing, it does not validate a gait.
//
// Safety lives HERE, below Conductor: the controller clamps commands to its limits and e-stops a
// limb on over-temperature on its own, whatever the brain says. Zero dependencies.

const fs = require('fs');
const path = require('path');
const os = require('os');

const ARM = ['sh-pitch', 'sh-roll', 'sh-yaw', 'elbow', 'wr-yaw', 'wr-pitch', 'wr-roll'];
const LEG = ['hip-yaw', 'hip-roll', 'hip-pitch', 'knee', 'ank-pitch', 'ank-roll'];
// [limb, joints, lead phase offset, role]
const LIMBS = [
  ['neck', ['yaw', 'pitch'], 0, 'gaze stabilisation'],
  ['waist', ['yaw', 'roll', 'pitch'], 0, 'trunk counter-rotation'],
  ['l-arm', ARM, Math.PI, 'arm swing, opposite l-leg'],
  ['r-arm', ARM, 0, 'arm swing, opposite r-leg'],
  ['l-hand', ['grip'], 0, 'grip'],
  ['r-hand', ['grip'], 0, 'grip'],
  ['l-leg', LEG, 0, 'stance + swing, anti-phase with r-leg'],
  ['r-leg', LEG, Math.PI, 'stance + swing, anti-phase with l-leg'],
];
const LIMITS = { freqMax: 2.0, ampMax: 1.0, tempMax: 80 };
const DT = 0.01;            // integrator step (s) — the 100 Hz loop Conductor is never inside
const K = 4;                // coupling gain
const RANGE = 0.6;          // joint half-range (rad)
const SLEW = 0.5;           // freq (Hz/s) and amp (1/s) slew — commands ramp, never jump
const TELEMETRY_S = 1;      // one state record per second per limb
const SCENARIOS = ['healthy', 'saturated', 'desync', 'fault', 'halted', 'stale'];

function lcg(seed) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); }
const r3 = (n) => Math.round(n * 1000) / 1000;

function makeRobot(scenario, hitLimb) {
  const rnd = lcg(33);
  const limbs = LIMBS.map(([name, joints, lead, role]) => {
    const hit = name === hitLimb ? scenario : 'healthy';
    return {
      name, role, lead, hit,
      mode: 'run', k: hit === 'desync' ? 0 : K,
      load: hit === 'saturated' ? 2 : hit === 'fault' ? 3 : 1,
      heat: hit === 'fault' ? 12 : 3,
      sync: null,
      joints: joints.map((n, j) => ({
        n, th: rnd() * 2 * Math.PI, off: j * Math.PI / 4,
        detune: hit === 'desync' ? 1 + 0.17 * j : 1,
        q: 0, qAct: 0, tau: 0, peakTau: 0, peakErr: 0, temp: 25,
      })),
    };
  });
  return { t: 0, freq: 1.0, amp: 0.5, freqT: 1.0, ampT: 0.5, limbs };
}

const slew = (v, target, max) => v + Math.max(-max, Math.min(max, target - v));

// One integrator step. Returns the events the controllers raised on their own (faults).
function step(robot, dt) {
  const raised = [];
  robot.freq = slew(robot.freq, robot.freqT, SLEW * dt);
  robot.amp = slew(robot.amp, robot.ampT, SLEW * dt);
  const w = 2 * Math.PI * robot.freq;
  const leads = robot.limbs.map((l) => l.joints[0].th - l.lead);
  // mean field of the limb leads: every lead is pulled toward the body's shared rhythm
  let mx = 0, my = 0;
  for (const p of leads) { mx += Math.cos(p); my += Math.sin(p); }
  const body = Math.atan2(my, mx);

  robot.limbs.forEach((l, li) => {
    const running = l.mode === 'run';
    const amp = running ? robot.amp : 0;
    const lead = l.joints[0];
    let cx = 0, cy = 0;
    l.joints.forEach((j, ji) => {
      const pull = ji === 0 ? Math.sin(body - leads[li]) : Math.sin(lead.th - j.th + j.off);
      if (running) j.th += (w * j.detune + l.k * pull) * dt;
      j.q = RANGE * amp * Math.sin(j.th);
      j.qAct += (j.q - j.qAct) * Math.min(1, dt / (0.03 * l.load));   // first-order actuator lag
      j.tau = running
        ? Math.min(1, l.load * (0.3 + 0.6 * amp * robot.freq * robot.freq * Math.abs(Math.cos(j.th))))
        : 0.1;
      j.temp += (l.heat * j.tau * j.tau - 0.05 * (j.temp - 25)) * dt;
      j.peakTau = Math.max(j.peakTau, j.tau);
      j.peakErr = Math.max(j.peakErr, Math.abs(j.q - j.qAct));
      cx += Math.cos(j.th - lead.th - j.off); cy += Math.sin(j.th - lead.th - j.off);
      if (running && j.temp > LIMITS.tempMax) {                       // firmware e-stop
        l.mode = 'estop';
        raised.push({ limb: l, ev: { type: 'fault', joint: j.n, reason: 'overtemp', temp: r3(j.temp) } });
      }
    });
    const R = Math.hypot(cx, cy) / l.joints.length;                   // phase coherence, 1 = locked
    l.sync = l.sync == null ? R : l.sync + (R - l.sync) * Math.min(1, dt / 0.5);   // short low-pass
  });
  robot.t += dt;
  return raised;
}

function stateEvent(robot, l) {
  const ev = {
    type: 'state', mode: l.mode, freq: r3(robot.freq), amp: r3(l.mode === 'run' ? robot.amp : 0), sync: r3(l.sync),
    joints: l.joints.map((j) => ({ n: j.n, q: r3(j.q), tau: r3(j.peakTau), temp: r3(j.temp), err: r3(j.peakErr) })),
  };
  for (const j of l.joints) { j.peakTau = 0; j.peakErr = 0; }
  return ev;
}

// Apply a brain command to one limb controller. The controller is the final authority: it
// clamps to its limits and refuses to re-energise a limb that is still hot.
function applyCommand(robot, l, c) {
  const out = [];
  if (c.cmd === 'set-gait') {
    for (const [key, max] of [['freq', LIMITS.freqMax], ['amp', LIMITS.ampMax]]) {
      if (c[key] == null) continue;
      const asked = Number(c[key]);
      if (!Number.isFinite(asked)) { out.push({ type: 'reject', cmd: c.cmd, reason: `${key} not a number` }); continue; }
      const applied = Math.max(0, Math.min(max, asked));
      if (applied !== asked) out.push({ type: 'clamp', field: key, asked, applied });
      robot[key + 'T'] = applied;                                     // gait is body-wide
    }
    out.push({ type: 'cmd', cmd: 'set-gait', freq: robot.freqT, amp: robot.ampT });
  } else if (c.cmd === 'halt') {
    if (l.mode === 'run') l.mode = 'halt';
    out.push({ type: 'cmd', cmd: 'halt' });
  } else if (c.cmd === 'resume') {
    const hot = Math.max(...l.joints.map((j) => j.temp));
    if (l.mode === 'estop' && hot > LIMITS.tempMax - 10) out.push({ type: 'reject', cmd: 'resume', reason: `still hot (${Math.round(hot)}°C)` });
    else { l.mode = 'run'; out.push({ type: 'cmd', cmd: 'resume' }); }
  }
  return out;
}

function unitDir(root, robotName, limb) { return path.join(root, 'robots', `${robotName}.${limb}`); }

function writeMeta(root, robotName) {
  for (const [limb, joints, , role] of LIMBS) {
    const dir = unitDir(root, robotName, limb);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ robot: robotName, limb, role, joints, limits: LIMITS }, null, 2) + '\n');
  }
}

// One-shot: simulate 30 s ending at `now` (deterministic — same steps every time, only the
// timestamps shift), write every limb's trail, exit.
function oneShot(a) {
  const robot = makeRobot(a.scenario, a.limb);
  const SECONDS = 30;
  const end = a.scenario === 'stale' ? a.now - 30 * 60000 : a.now;
  const trails = new Map(robot.limbs.map((l) => [l, []]));
  const stamp = () => Math.round(end - (SECONDS - robot.t) * 1000);
  const steps = Math.round(SECONDS / DT), perTel = Math.round(TELEMETRY_S / DT);
  for (let i = 1; i <= steps; i++) {
    if (a.scenario === 'halted' && i === Math.round(20 / DT)) {
      const l = robot.limbs.find((x) => x.name === a.limb);
      for (const ev of applyCommand(robot, l, { cmd: 'halt' })) trails.get(l).push({ ts: stamp(), ...ev });
    }
    for (const { limb, ev } of step(robot, DT)) trails.get(limb).push({ ts: stamp(), ...ev });
    if (i % perTel === 0) for (const l of robot.limbs) trails.get(l).push({ ts: stamp(), ...stateEvent(robot, l) });
  }
  writeMeta(a.dir, a.name);
  for (const [l, evs] of trails) {
    fs.writeFileSync(path.join(unitDir(a.dir, a.name, l.name), 'events.jsonl'), evs.map((e) => JSON.stringify(e)).join('\n') + '\n');
  }
  console.log(`fakerobot "${a.name}" (${a.scenario} @ ${a.limb}) → ${path.join(a.dir, 'robots')}  (8 limbs, 33 DoF)`);
}

// Live: integrate in real time, append telemetry, poll each limb's control.jsonl for commands.
function runLive(a) {
  const robot = makeRobot('healthy', null);
  writeMeta(a.dir, a.name);
  const files = new Map(), offsets = new Map(), lines = new Map();
  for (const l of robot.limbs) {
    const dir = unitDir(a.dir, a.name, l.name);
    files.set(l, path.join(dir, 'events.jsonl'));
    fs.writeFileSync(files.get(l), '');
    const ctl = path.join(dir, 'control.jsonl');
    offsets.set(l, fs.existsSync(ctl) ? fs.statSync(ctl).size : 0);  // ignore stale commands
    lines.set(l, 0);
  }
  const emit = (l, ev) => {
    const f = files.get(l);
    fs.appendFileSync(f, JSON.stringify({ ts: Date.now(), ...ev }) + '\n');
    lines.set(l, lines.get(l) + 1);
    if (lines.get(l) > 1500) {                                        // keep the trail bounded
      const keep = fs.readFileSync(f, 'utf8').trim().split('\n').slice(-500);
      fs.writeFileSync(f, keep.join('\n') + '\n'); lines.set(l, keep.length);
    }
  };
  const poll = (l) => {
    const ctl = path.join(path.dirname(files.get(l)), 'control.jsonl');
    let size; try { size = fs.statSync(ctl).size; } catch { return; }
    const from = offsets.get(l);
    if (size <= from) return;
    const buf = Buffer.alloc(size - from);
    const fd = fs.openSync(ctl, 'r'); fs.readSync(fd, buf, 0, buf.length, from); fs.closeSync(fd);
    const text = buf.toString('utf8');
    const complete = text.slice(0, text.lastIndexOf('\n') + 1);       // leave a half-written line
    offsets.set(l, from + Buffer.byteLength(complete));
    for (const line of complete.split('\n')) {
      if (!line.trim()) continue;
      let c; try { c = JSON.parse(line); } catch { continue; }
      for (const ev of applyCommand(robot, l, c)) emit(l, ev);
    }
  };
  console.log(`fakerobot "${a.name}" live → ${path.join(a.dir, 'robots')}   (Ctrl-C to stop)`);
  let last = Date.now(), sinceTel = 0;
  const started = last;
  const timer = setInterval(() => {
    const now = Date.now();
    let dt = Math.min(0.25, (now - last) / 1000); last = now;
    for (const l of robot.limbs) poll(l);
    for (; dt > 0; dt -= DT) for (const { limb, ev } of step(robot, Math.min(DT, dt))) emit(limb, ev);
    sinceTel += 1;
    if (sinceTel >= TELEMETRY_S * 50) { sinceTel = 0; for (const l of robot.limbs) emit(l, stateEvent(robot, l)); }
    if (a.seconds && now - started >= a.seconds * 1000) { clearInterval(timer); }
  }, 20);
}

function parseArgs(argv) {
  const a = { name: null, scenario: 'healthy', limb: 'l-leg', dir: process.env.FLEET_DIR || path.join(os.homedir(), '.fleet'), now: Date.now(), run: false, seconds: 0 };
  for (let i = 2; i < argv.length; i++) {
    const v = argv[i];
    if (v === '--scenario') a.scenario = argv[++i];
    else if (v === '--limb') a.limb = argv[++i];
    else if (v === '--dir') a.dir = argv[++i];
    else if (v === '--now') a.now = parseInt(argv[++i], 10);
    else if (v === '--seconds') a.seconds = Number(argv[++i]);
    else if (v === '--run') a.run = true;
    else if (!a.name && !v.startsWith('--')) a.name = v;
  }
  return a;
}

function main() {
  const a = parseArgs(process.argv);
  const usage = 'usage: fakerobot <robot> [--scenario ' + SCENARIOS.join('|') + '] [--limb <limb>] [--dir <root>] | --run [--seconds N]';
  if (!a.name || !/^[A-Za-z0-9_-]+$/.test(a.name)) { console.error(usage); process.exit(1); }
  if (!SCENARIOS.includes(a.scenario)) { console.error(`fakerobot: unknown scenario "${a.scenario}"\n${usage}`); process.exit(1); }
  if (!LIMBS.some(([n]) => n === a.limb)) { console.error(`fakerobot: unknown limb "${a.limb}" (${LIMBS.map(([n]) => n).join(', ')})`); process.exit(1); }
  if (!Number.isFinite(a.now)) { console.error('fakerobot: --now must be an ms epoch'); process.exit(1); }
  if (a.run) runLive(a); else oneShot(a);
}

if (require.main === module) main();
module.exports = { LIMBS, LIMITS, makeRobot, step, applyCommand, stateEvent };
