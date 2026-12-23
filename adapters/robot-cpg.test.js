#!/usr/bin/env node
'use strict';

// No-mock tests for the robot-cpg adapter. Builds real 33-DoF trails with tools/fakerobot.js into
// isolated FLEET_DIRs, runs them through the real engine, and asserts the hierarchy, the
// fault/saturated/desync signals, the typed control gate, and a closed brain → controller loop.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

let pass = 0;
function ok(name, cond) { assert.ok(cond, name); console.log('  ✓ ' + name); pass++; }

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'conductor-robot-'));
process.env.FLEET_DIR = base;

const engine = require('../engine');
const robot = require('./robot-cpg');
const sim = require('../tools/fakerobot');
const brain = require('../tools/robotbrain');

const NOW = Date.now();
async function scenario(sc, limb = 'l-leg') {
  const root = path.join(base, sc);
  execFileSync('node', [path.join(__dirname, '..', 'tools', 'fakerobot.js'), 'atlas', '--scenario', sc, '--limb', limb, '--dir', root, '--now', String(NOW)], { encoding: 'utf8' });
  process.env.FLEET_DIR = root;                 // fleetRoot() is read per call
  const rows = await engine.collect(robot, {});
  return { root, rows, by: Object.fromEntries(rows.map((r) => [r.limb, r])) };
}

(async () => {
  console.log('conductor robot-cpg adapter tests:');

  // --- hierarchy -------------------------------------------------------------------------
  const h = await scenario('healthy');
  ok('one row per limb controller (8)', h.rows.length === 8);
  ok('joints ride on the rows: 33 DoF in total', h.rows.reduce((n, r) => n + r.dof, 0) === 33);
  ok('healthy limbs are TRACKING (active)', h.rows.every((r) => r.status === 'active'));
  ok('oscillators phase-lock (coherence > 0.95)', h.rows.filter((r) => r.dof > 1).every((r) => r.sync > 0.95));
  ok('row identity = robot · limb', h.by['l-leg'].id === 'atlas.l-leg' && h.by['l-leg'].label === 'atlas · l-leg' && h.by['l-leg'].title === 'Left leg');
  ok('role from meta → intent', /anti-phase/.test(h.by['l-leg'].intent));
  ok('context chips carry DoF, gait and torque', h.by['l-leg'].context.includes('6 DoF') && h.by['l-leg'].context.includes('1 Hz') && h.by['l-leg'].context.some((c) => /^τ/.test(c)));

  // --- signals ---------------------------------------------------------------------------
  const sat = await scenario('saturated');
  ok('overloaded limb is SATURATED', sat.by['l-leg'].status === 'saturated' && sat.by['l-leg'].tauPeak >= 0.95);
  ok('only the hit limb is flagged', sat.rows.filter((r) => r.status !== 'active').length === 1);
  ok('problems sort first', sat.rows[0].limb === 'l-leg');

  const de = await scenario('desync');
  ok('uncoupled limb is DESYNC (coherence < 0.8)', de.by['l-leg'].status === 'desync' && de.by['l-leg'].sync < 0.8);

  const fa = await scenario('fault');
  ok('controller e-stops on over-temperature by itself → FAULT', fa.by['l-leg'].status === 'fault' && fa.by['l-leg'].mode === 'estop');
  ok('fault names the joint and reason', /overtemp/.test(fa.by['l-leg'].lastAction) && fa.by['l-leg'].recent.some((e) => e.kind === 'fault' && e.actor === 'controller'));

  const ha = await scenario('halted');
  ok('limb the brain halted is HALTED', ha.by['l-leg'].status === 'halted');
  ok('applied brain command is recorded as actor "brain"', ha.by['l-leg'].recent.some((e) => e.actor === 'brain' && /halt/.test(e.summary)));

  const st = await scenario('stale');
  ok('a silent controller is SILENT (idle), not tracking', st.rows.every((r) => r.status === 'idle'));

  // malformed lines must not crash the scan
  fs.appendFileSync(path.join(h.root, 'robots', 'atlas.neck', 'events.jsonl'), 'not json\n{broken\n');
  process.env.FLEET_DIR = h.root;
  ok('malformed trail lines are skipped', (await engine.collect(robot, {})).length === 8);

  // --- the typed gate --------------------------------------------------------------------
  const ctl = path.join(h.root, 'robots', 'atlas.l-leg', 'control.jsonl');
  const lines = () => (fs.existsSync(ctl) ? fs.readFileSync(ctl, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  ok('set-gait in range is written', robot.control.send('atlas.l-leg', { cmd: 'set-gait', freq: 1.4, amp: 0.6 }).ok && lines().length === 1);
  ok('only typed fields reach the controller', JSON.stringify(Object.keys(lines()[0]).sort()) === JSON.stringify(['amp', 'cmd', 'freq', 'ts']));
  const over = robot.control.send('atlas.l-leg', { cmd: 'set-gait', freq: 5 });
  ok('set-gait above the limit is refused, not clamped', !over.ok && /outside limit/.test(over.error) && lines().length === 1);
  ok('non-numeric gait is refused', !robot.control.send('atlas.l-leg', { cmd: 'set-gait', freq: '1.2' }).ok);
  ok('NaN / negative gait is refused', !robot.control.send('atlas.l-leg', { cmd: 'set-gait', amp: NaN }).ok && !robot.control.send('atlas.l-leg', { cmd: 'set-gait', amp: -0.1 }).ok);
  ok('empty set-gait is refused', !robot.control.send('atlas.l-leg', { cmd: 'set-gait' }).ok);
  ok('unknown command is refused', !robot.control.send('atlas.l-leg', { cmd: 'backflip' }).ok);
  ok('path traversal in the target is refused', !robot.control.send('../x', { cmd: 'halt' }).ok);
  ok('resume without a confirm token is refused', !robot.control.send('atlas.l-leg', { cmd: 'resume' }).ok);
  ok('resume with the confirm token is written, token not persisted',
    robot.control.send('atlas.l-leg', { cmd: 'resume', confirm: 'resume' }).ok && !('confirm' in lines()[lines().length - 1]));
  ok('halt needs no token (stopping is always safe)', robot.control.send('atlas.l-leg', { cmd: 'halt' }).ok);
  const bh = robot.control.broadcast({ cmd: 'halt' });
  ok('halt broadcasts to all 8 limbs', bh.ok && bh.sent === 8);
  ok('resume can never be broadcast', !robot.control.broadcast({ cmd: 'resume', confirm: 'resume' }).ok);
  ok('set-gait cannot be broadcast', !robot.control.broadcast({ cmd: 'set-gait', freq: 1 }).ok);

  // --- the controller is the final authority ---------------------------------------------
  const r = sim.makeRobot('healthy', null);
  const leg = r.limbs.find((l) => l.name === 'l-leg');
  const clamped = sim.applyCommand(r, leg, { cmd: 'set-gait', freq: 9 });
  ok('controller clamps a command that bypassed the gate', r.freqT === sim.LIMITS.freqMax && clamped.some((e) => e.type === 'clamp'));
  const hot = sim.makeRobot('fault', 'l-leg');
  const hotLeg = hot.limbs.find((l) => l.name === 'l-leg');
  for (let i = 0; i < 1000 && hotLeg.mode !== 'estop'; i++) sim.step(hot, 0.01);
  ok('controller refuses to resume a limb that is still hot', hotLeg.mode === 'estop' && sim.applyCommand(hot, hotLeg, { cmd: 'resume' }).some((e) => e.type === 'reject') && hotLeg.mode === 'estop');

  // --- brain decisions (pure) ------------------------------------------------------------
  ok('brain: healthy body → no commands', brain.decide(h.rows.map((x) => ({ ...x }))).length === 0);
  const dSat = brain.decide(sat.rows);
  ok('brain: saturation → slow the gait 15%', dSat.length === 1 && dSat[0].command.cmd === 'set-gait' && dSat[0].command.freq === 0.85);
  const dDe = brain.decide(de.rows);
  ok('brain: desync → halt that limb only', dDe.length === 1 && dDe[0].target === 'atlas.l-leg' && dDe[0].command.cmd === 'halt');
  const dFa = brain.decide(fa.rows);
  ok('brain: fault → halt the whole body', dFa.length === 1 && dFa[0].broadcast === true && dFa[0].command.cmd === 'halt');
  ok('brain never issues resume', [dSat, dDe, dFa].flat().every((a) => a.command.cmd !== 'resume'));
  ok('brain ignores silent controllers', brain.decide(st.rows).length === 0);

  // --- closed loop: brain command → control.jsonl → controller → trail → row -------------
  process.env.FLEET_DIR = sat.root;
  const sent = await brain.tick();
  const satCtl = path.join(sat.root, 'robots', 'atlas.l-leg', 'control.jsonl');
  const cmd = JSON.parse(fs.readFileSync(satCtl, 'utf8').trim().split('\n').pop());
  ok('brain tick writes the slow-down through the gate', sent.length === 1 && sent[0].ok && cmd.cmd === 'set-gait' && cmd.freq === 0.85);
  const body = sim.makeRobot('saturated', 'l-leg');
  const bl = body.limbs.find((l) => l.name === 'l-leg');
  sim.applyCommand(body, bl, cmd);
  for (let i = 0; i < 500; i++) sim.step(body, 0.01);
  sim.stateEvent(body, bl);                                   // drop the transient peak
  for (let i = 0; i < 200; i++) sim.step(body, 0.01);
  ok('controller slews to the commanded gait', Math.abs(body.freq - 0.85) < 1e-9);

  fs.rmSync(base, { recursive: true, force: true });
  console.log(`\n${pass} passed`);
})().catch((e) => { console.error('\n✗ ' + e.message); process.exit(1); });
