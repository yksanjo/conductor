#!/usr/bin/env node
'use strict';

// robotbrain — the smallest possible "brain" over the robot-cpg adapter: a slow, model-free
// supervisory loop. Once a second it reads every limb controller's row through the engine and
// sends at most a few low-dimensional commands back through the adapter's typed gate.
//
//   node tools/robotbrain.js [--interval 1000] [--once]
//
// Rules (decide() is pure — an LLM brain would replace it and keep the same gate):
//   any limb in FAULT      → halt the whole body
//   a limb in DESYNC       → halt that limb
//   any limb SATURATED     → slow the gait 15% (never below 0.3 Hz)
// The brain never resumes anything: re-energising a limb is the human's call (confirm token).

const engine = require('../engine');
const adapter = require('../adapters/robot-cpg');

const MIN_FREQ = 0.3;

function decide(rows) {
  const live = rows.filter((r) => r.status !== 'idle');
  if (live.some((r) => r.status === 'fault')) {
    return live.some((r) => r.mode === 'run') ? [{ broadcast: true, command: { cmd: 'halt' }, why: 'a limb faulted' }] : [];
  }
  const actions = [];
  for (const r of live) if (r.status === 'desync') actions.push({ target: r.id, command: { cmd: 'halt' }, why: `${r.limb} lost rhythm` });
  const sat = live.filter((r) => r.status === 'saturated');
  if (sat.length) {
    const freq = Math.max(MIN_FREQ, Math.round(sat[0].freq * 0.85 * 100) / 100);
    // gait is body-wide inside the CPG, so one controller is enough to carry it
    if (freq < sat[0].freq) actions.push({ target: sat[0].id, command: { cmd: 'set-gait', freq }, why: `${sat.map((r) => r.limb).join(', ')} saturated` });
  }
  return actions;
}

async function tick() {
  const rows = await engine.collect(adapter, {});
  const out = [];
  for (const a of decide(rows)) {
    const res = a.broadcast ? adapter.control.broadcast(a.command) : adapter.control.send(a.target, a.command);
    out.push({ ...a, ok: !!res.ok, error: res.error });
    console.log(`brain: ${a.broadcast ? 'ALL' : a.target} ← ${JSON.stringify(a.command)}  (${a.why})${res.ok ? '' : '  ✗ ' + res.error}`);
  }
  return out;
}

async function main() {
  const argv = process.argv.slice(2);
  const i = argv.indexOf('--interval');
  const interval = i >= 0 ? Number(argv[i + 1]) : 1000;
  if (!Number.isFinite(interval) || interval < 100) { console.error('robotbrain: --interval must be ≥ 100 ms'); process.exit(1); }
  if (argv.includes('--once')) { await tick(); return; }
  console.log(`robotbrain: supervising ${adapter.fleetRoot()}/robots every ${interval} ms   (Ctrl-C to stop)`);
  for (;;) { await tick(); await new Promise((r) => setTimeout(r, interval)); }
}

if (require.main === module) main().catch((e) => { console.error(e); process.exit(1); });
module.exports = { decide, tick };
