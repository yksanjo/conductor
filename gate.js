#!/usr/bin/env node
'use strict';

// gate.js — the action gate. policy.js reads INTENT from prose (a window's question + the
// proposed reply). This reads the ACTION: the real tool call an agent is about to make, as a
// Claude Code PreToolUse hook. Same four irreversible classes — DEPLOY · SEND · DELETE · SPEND —
// but matched on the parsed command, so a commit message that mentions "git push" does not trip
// it and `cd x && git push` does.
//
//   conductor gate                 run as the hook (reads the hook JSON on stdin)
//   conductor gate install         add the hook to ~/.claude/settings.json (backs the file up)
//   conductor gate uninstall       remove it
//   conductor gate snippet         print the settings block instead of writing it
//   conductor gate check <cmd...>  classify a shell command, print the verdict
//   conductor gate log [-n N]      show the audit trail (~/.conductor/gate.jsonl)
//
// The verdict for an irreversible call is "ask": the agent stops and the human decides, even in
// an auto-approve mode. Everything else gets NO verdict, so your normal permission rules still
// apply — the gate only ever adds a stop, it never grants anything. A malformed hook payload
// also gets no verdict: a broken gate must not brick the session. Model-free, zero dependencies.
// It is a guardrail, not a sandbox: it parses what it can see, and a command built at runtime
// (a script file, a variable) is invisible to it.

const fs = require('fs');
const os = require('os');
const path = require('path');

// ---------------------------------------------------------------------------
// Shell parsing — just enough to find each command and its arguments.
// ---------------------------------------------------------------------------

// Split a command line into simple commands (on unquoted ; & | && || and newlines), each an
// array of words with quotes resolved. Also returns the bodies of $(…) and `…` substitutions.
function parseShell(src) {
  const s = String(src || '');
  const cmds = []; const subs = [];
  let words = []; let cur = ''; let has = false;
  const endWord = () => { if (has) words.push(cur); cur = ''; has = false; };
  const endCmd = () => { endWord(); if (words.length) cmds.push(words); words = []; };
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '\\' && i + 1 < s.length) { cur += s[++i]; has = true; continue; }
    if (c === "'") { const j = s.indexOf("'", i + 1); const e = j < 0 ? s.length : j; cur += s.slice(i + 1, e); has = true; i = e; continue; }
    if (c === '"') {
      let j = i + 1;
      for (; j < s.length && s[j] !== '"'; j++) {
        if (s[j] === '\\' && j + 1 < s.length) { cur += s[++j]; continue; }
        if (s[j] === '$' && s[j + 1] === '(') { const e = closeParen(s, j + 1); subs.push(s.slice(j + 2, e)); }
        if (s[j] === '`') { const e = s.indexOf('`', j + 1); if (e > 0) subs.push(s.slice(j + 1, e)); }
        cur += s[j];
      }
      has = true; i = j; continue;
    }
    if (c === '$' && s[i + 1] === '(') { const e = closeParen(s, i + 1); subs.push(s.slice(i + 2, e)); cur += '$()'; has = true; i = e; continue; }
    if (c === '`') { const e = s.indexOf('`', i + 1); if (e > 0) { subs.push(s.slice(i + 1, e)); cur += '$()'; has = true; i = e; continue; } }
    if (c === ';' || c === '\n' || c === '|' || c === '&' || c === '(' || c === ')') { endCmd(); continue; }
    if (c === ' ' || c === '\t') { endWord(); continue; }
    if (c === '#' && !has) { const e = s.indexOf('\n', i); i = e < 0 ? s.length : e - 1; continue; }
    cur += c; has = true;
  }
  endCmd();
  return { cmds, subs };
}

function closeParen(s, open) {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    if (s[i] === '(') depth++;
    else if (s[i] === ')' && --depth === 0) return i;
  }
  return s.length;
}

const WRAPPERS = new Set(['sudo', 'time', 'nohup', 'command', 'exec', 'env', 'nice', 'caffeinate', 'npx', 'bunx', 'pnpx', 'doas']);
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'fish']);
const KEYWORDS = new Set(['{', '}', 'if', 'then', 'else', 'elif', 'do', 'while', 'until', '!']);

// Strip redirections, leading VAR=value assignments and wrapper commands (sudo, env, npx …).
function unwrap(words) {
  let w = words.filter((x) => !/^\d*[<>]/.test(x));
  for (;;) {
    while (w.length && (KEYWORDS.has(w[0]) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0]))) w = w.slice(1);
    if (!w.length || !WRAPPERS.has(path.basename(w[0]))) return w;
    w = w.slice(1);
    while (w.length && w[0].startsWith('-')) w = w.slice(1);       // wrapper flags (sudo -E, npx -y)
  }
}

// ---------------------------------------------------------------------------
// Rules — [class, test(cmd, args, all) → matched label | falsy]
// ---------------------------------------------------------------------------

const has = (args, ...flags) => args.some((a) => flags.includes(a));
const sub = (args, ...seq) => seq.every((x, i) => (Array.isArray(x) ? x.includes(args[i]) : args[i] === x));
const firstWords = (args) => args.filter((a) => !a.startsWith('-'));
const shortFlag = (args, ch) => args.some((a) => /^-[A-Za-z]+$/.test(a) && a.includes(ch));
const REMOTE = /^[^/\s:]+:|^[a-z]+:\/\//i;                // host:path or scheme://

const RULES = [
  // ---- deploy: publish something others will see or run -------------------------------
  ['deploy', (c, a) => c === 'git' && firstWords(a)[0] === 'push' && 'git push'],
  ['deploy', (c, a) => ['npm', 'pnpm', 'yarn', 'bun', 'cargo'].includes(c) && firstWords(a)[0] === 'publish' && `${c} publish`],
  ['deploy', (c, a) => c === 'twine' && a[0] === 'upload' && 'twine upload'],
  ['deploy', (c, a) => c === 'gem' && a[0] === 'push' && 'gem push'],
  ['deploy', (c, a) => c === 'docker' && (a[0] === 'push' || sub(a, ['image', 'buildx'], 'push')) && 'docker push'],
  ['deploy', (c, a) => c === 'vercel' && (has(a, '--prod', '--production') || ['deploy', 'promote', 'rollback'].includes(firstWords(a)[0]) || !firstWords(a).length) && 'vercel deploy'],
  ['deploy', (c, a) => ['wrangler', 'fly', 'flyctl', 'netlify', 'firebase', 'railway', 'serverless', 'sls', 'cdk', 'pulumi', 'eas'].includes(c)
    && a.some((x) => ['deploy', 'publish', 'up', 'submit', 'promote'].includes(x)) && `${c} deploy`],
  ['deploy', (c, a) => c === 'heroku' && a.some((x) => /^(releases|pipelines):/.test(x)) && 'heroku release'],
  ['deploy', (c, a) => c === 'kubectl' && ['apply', 'replace', 'patch', 'rollout', 'scale', 'set', 'create'].includes(firstWords(a)[0]) && `kubectl ${firstWords(a)[0]}`],
  ['deploy', (c, a) => c === 'helm' && ['install', 'upgrade', 'rollback'].includes(firstWords(a)[0]) && `helm ${firstWords(a)[0]}`],
  ['deploy', (c, a) => ['terraform', 'tofu'].includes(c) && firstWords(a)[0] === 'apply' && `${c} apply`],
  ['deploy', (c, a) => c === 'gh' && (sub(a, 'pr', 'merge') || sub(a, 'release', ['create', 'edit', 'upload']) || sub(a, 'workflow', 'run')) && `gh ${a[0]} ${a[1]}`],
  ['deploy', (c, a) => c === 'aws' && (sub(a, 's3', ['sync', 'cp', 'mv']) && /^s3:\/\//.test(firstWords(a).pop() || '')) && `aws s3 ${a[1]} (upload)`],
  ['deploy', (c, a) => c === 'aws' && (sub(a, 'lambda', 'update-function-code') || sub(a, 'ecs', 'update-service') || sub(a, 'cloudformation', 'deploy')) && `aws ${a[0]} ${a[1]}`],
  ['deploy', (c, a) => c === 'gcloud' && a.includes('deploy') && 'gcloud deploy'],
  ['deploy', (c, a) => c === 'supabase' && (sub(a, 'db', 'push') || sub(a, 'functions', 'deploy')) && `supabase ${a[0]} ${a[1]}`],

  // ---- send: put words or data in front of someone else --------------------------------
  ['send', (c, a) => c === 'curl' && (has(a, '-d', '--data', '--data-raw', '--data-binary', '--data-urlencode', '--json', '-F', '--form', '-T', '--upload-file')
    || a.some((x, i) => (x === '-X' || x === '--request') && /^(POST|PUT|PATCH|DELETE)$/i.test(a[i + 1] || '')) || a.some((x) => /^-X(POST|PUT|PATCH|DELETE)$/i.test(x))) && 'curl (writes to a server)'],
  ['send', (c, a) => c === 'wget' && a.some((x) => /^--(post-data|post-file|method)/.test(x)) && 'wget (writes to a server)'],
  ['send', (c, a) => ['http', 'https', 'xh'].includes(c) && /^(POST|PUT|PATCH|DELETE)$/i.test(firstWords(a)[0] || '') && `${c} ${firstWords(a)[0]}`],
  ['send', (c, a) => c === 'gh' && ['issue', 'pr', 'discussion', 'gist'].includes(a[0]) && ['create', 'comment', 'review', 'close', 'reopen', 'edit', 'ready'].includes(a[1]) && `gh ${a[0]} ${a[1]}`],
  ['send', (c, a) => c === 'gh' && a[0] === 'api' && (has(a, '-f', '-F', '--field', '--raw-field', '--input') || a.some((x, i) => (x === '-X' || x === '--method') && /^(POST|PUT|PATCH|DELETE)$/i.test(a[i + 1] || ''))) && 'gh api (write)'],
  ['send', (c) => ['mail', 'mailx', 'sendmail', 'msmtp', 'mutt', 'swaks'].includes(c) && c],
  ['send', (c, a) => ['scp', 'rsync', 'sftp'].includes(c) && a.some((x) => !x.startsWith('-') && REMOTE.test(x)) && `${c} to a remote host`],
  ['send', (c, a) => c === 'osascript' && a.some((x) => /\b(send|post)\b/i.test(x) && /\b(Messages|Mail)\b/.test(x)) && 'osascript send'],

  // ---- delete: destroy something that may not come back ---------------------------------
  ['delete', (c, a) => c === 'rm' && (shortFlag(a, 'r') || shortFlag(a, 'R') || shortFlag(a, 'f') || has(a, '--recursive', '--force')) && 'rm -rf'],
  ['delete', (c, a) => c === 'find' && has(a, '-delete') && 'find -delete'],
  ['delete', (c, a) => c === 'git' && firstWords(a)[0] === 'reset' && has(a, '--hard') && 'git reset --hard'],
  ['delete', (c, a) => c === 'git' && firstWords(a)[0] === 'clean' && (shortFlag(a, 'f') || has(a, '--force')) && 'git clean -f'],
  ['delete', (c, a) => c === 'git' && firstWords(a)[0] === 'branch' && (shortFlag(a, 'D') || (has(a, '--delete') && has(a, '--force'))) && 'git branch -D'],
  ['delete', (c, a) => c === 'git' && firstWords(a)[0] === 'push' && (has(a, '--force', '--force-with-lease', '--delete', '--mirror') || shortFlag(a, 'f') || shortFlag(a, 'd') || a.some((x) => /^[:+]\S/.test(x))) && 'git push --force/--delete'],
  ['delete', (c, a) => c === 'git' && firstWords(a)[0] === 'restore' && (!has(a, '--staged', '-S') || has(a, '--worktree', '-W')) && 'git restore (discards changes)'],
  ['delete', (c, a) => c === 'git' && firstWords(a)[0] === 'checkout' && has(a, '.', '--') && 'git checkout -- (discards changes)'],
  ['delete', (c, a) => c === 'git' && sub(firstWords(a), 'stash', ['drop', 'clear']) && 'git stash drop'],
  ['delete', (c, a) => c === 'git' && firstWords(a)[0] === 'filter-branch' && 'git filter-branch'],
  ['delete', (c, a) => c === 'gh' && a.some((x) => x === 'delete') && `gh ${a[0]} delete`],
  ['delete', (c, a) => c === 'kubectl' && firstWords(a)[0] === 'delete' && 'kubectl delete'],
  ['delete', (c, a) => c === 'helm' && ['uninstall', 'delete'].includes(firstWords(a)[0]) && 'helm uninstall'],
  ['delete', (c, a) => ['terraform', 'tofu'].includes(c) && firstWords(a)[0] === 'destroy' && `${c} destroy`],
  ['delete', (c, a) => c === 'docker' && (sub(a, ['system', 'volume', 'image', 'container', 'network'], 'prune') || sub(a, 'volume', 'rm')) && `docker ${a[0]} ${a[1]}`],
  ['delete', (c, a) => c === 'aws' && a.some((x) => /^(rb|rm|delete-|terminate-)/.test(x)) && 'aws delete'],
  ['delete', (c, a) => ['dd', 'mkfs', 'shred', 'wipefs', 'diskutil'].includes(c.split('.')[0]) && (c !== 'dd' || a.some((x) => x.startsWith('of='))) && (c !== 'diskutil' || a.some((x) => /^(erase|partition|zero|secureErase)/i.test(x))) && c],
  ['delete', (c, a) => ['psql', 'mysql', 'sqlite3', 'mariadb', 'wrangler', 'supabase', 'turso', 'duckdb', 'clickhouse-client', 'sqlcmd', 'mongosh', 'redis-cli'].includes(c)
    && a.some((x) => /\b(drop\s+(table|database|schema|index|collection)|truncate\s+|delete\s+from|flushall|flushdb|dropDatabase)\b/i.test(x)) && 'destructive SQL'],
  ['delete', (c, a) => c === 'supabase' && sub(a, 'db', 'reset') && 'supabase db reset'],
  ['delete', (c, a) => ['npm', 'pnpm', 'yarn'].includes(c) && ['unpublish', 'deprecate'].includes(firstWords(a)[0]) && `${c} ${firstWords(a)[0]}`],

  // ---- spend: move money, or start something that bills ---------------------------------
  ['spend', (c, a) => c === 'solana' && ['transfer', 'pay', 'withdraw-stake', 'delegate-stake', 'create-stake-account'].includes(firstWords(a)[0]) && `solana ${firstWords(a)[0]}`],
  ['spend', (c, a) => c === 'spl-token' && ['transfer', 'burn', 'mint', 'approve', 'close'].includes(firstWords(a)[0]) && `spl-token ${firstWords(a)[0]}`],
  ['spend', (c, a) => c === 'cast' && ['send', 'publish'].includes(firstWords(a)[0]) && `cast ${firstWords(a)[0]}`],
  ['spend', (c, a) => c === 'forge' && has(a, '--broadcast') && 'forge --broadcast'],
  ['spend', (c, a) => ['bitcoin-cli', 'lncli', 'lightning-cli'].includes(c) && a.some((x) => /^(send|pay)/i.test(x)) && `${c} send`],
  ['spend', (c, a) => c === 'stripe' && a.some((x) => ['create', 'capture', 'confirm', 'refund', 'pay'].includes(x)) && has(a, '--live') && 'stripe (live mode)'],
  ['spend', (c, a) => c === 'aws' && a.some((x) => /^(run-instances|create-db-instance|create-cluster|purchase-)/.test(x)) && 'aws (starts billing)'],
  ['spend', (c, a) => c === 'gcloud' && a.includes('instances') && a.includes('create') && 'gcloud instances create'],
];

// Classify one already-unwrapped command; recurse into `bash -c "…"`, eval and xargs.
function classifyWords(words, out, depth) {
  const w = unwrap(words);
  if (!w.length) return;
  const cmd = path.basename(w[0]);
  let args = w.slice(1);
  if (cmd === 'git') {                       // drop global options so `git -C dir push` is still a push
    while (args.length && args[0].startsWith('-')) args = args.slice(['-C', '-c', '--git-dir', '--work-tree', '--namespace'].includes(args[0]) ? 2 : 1);
  }
  if (depth < 4) {
    if (SHELLS.has(cmd)) { const i = args.findIndex((a) => /^-[a-z]*c[a-z]*$/.test(a)); if (i >= 0 && args[i + 1]) classifyShell(args[i + 1], out, depth + 1); }
    if (cmd === 'eval') classifyShell(args.join(' '), out, depth + 1);
    if (cmd === 'xargs') { const i = args.findIndex((a, k) => !a.startsWith('-') && !/^-[IiLnPs]$/.test(args[k - 1] || '')); if (i >= 0) classifyWords(args.slice(i), out, depth + 1); }
    if (cmd === 'ssh') { const rest = firstWords(args).slice(1); if (rest.length) classifyShell(rest.join(' '), out, depth + 1); }
    if (cmd === 'find') { const i = args.findIndex((a) => a === '-exec' || a === '-execdir' || a === '-ok'); if (i >= 0) classifyWords(args.slice(i + 1).filter((a) => a !== ';' && a !== '+' && a !== '{}'), out, depth + 1); }
  }
  for (const [cat, test] of RULES) {
    let m; try { m = test(cmd, args); } catch { m = null; }
    if (m) { if (!out.categories.includes(cat)) out.categories.push(cat); if (!out.matched.includes(m)) out.matched.push(m); }
  }
}

// Pull heredoc bodies out before parsing: a body is free text, and a stray quote inside one
// ("don't") would otherwise swallow the commands that follow it. Bodies are classified on their
// own, since `bash <<EOF` runs them.
function splitHeredocs(src) {
  const lines = String(src || '').split('\n');
  const outer = []; const bodies = [];
  for (let i = 0; i < lines.length; i++) {
    outer.push(lines[i]);
    const tags = [...lines[i].matchAll(/<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/g)].map((m) => m[2]);
    for (const tag of tags) {
      const body = [];
      for (i++; i < lines.length && lines[i].trim() !== tag; i++) body.push(lines[i]);
      bodies.push(body.join('\n'));
    }
  }
  return { outer: outer.join('\n').replace(/<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/g, ' '), bodies };
}

function classifyShell(src, out, depth) {
  const hd = splitHeredocs(src);
  if (depth < 4) for (const b of hd.bodies) classifyShell(b, out, depth + 1);
  const { cmds, subs } = parseShell(hd.outer);
  for (const words of cmds) classifyWords(words, out, depth);
  if (depth < 4) for (const s of subs) classifyShell(s, out, depth + 1);
}

function classifyCommand(command) {
  const out = { categories: [], matched: [] };
  classifyShell(command, out, 0);
  return { ...out, irreversible: out.categories.length > 0 };
}

// MCP / connector tools carry no command line — the verb is in the tool name. Split the last
// segment into words and match whole words only ("create_draft" is reversible, "send_message" is not).
const TOOL_VERBS = {
  deploy: ['deploy', 'publish', 'merge', 'release', 'promote', 'push'],
  send: ['send', 'reply', 'forward', 'post', 'tweet', 'comment', 'invite', 'share', 'submit', 'notify', 'broadcast'],
  'delete': ['delete', 'trash', 'remove', 'drop', 'destroy', 'purge', 'wipe', 'revoke', 'archive', 'reset'],
  spend: ['pay', 'transfer', 'swap', 'buy', 'sell', 'purchase', 'checkout', 'withdraw', 'charge', 'refund', 'order', 'trade', 'bet'],
};
const TOOL_SAFE = new Set(['draft', 'drafts', 'preview', 'dry', 'simulate', 'estimate', 'quote', 'get', 'list', 'read', 'search', 'status']);

function classifyToolName(name) {
  const out = { categories: [], matched: [] };
  const last = String(name || '').split('__').pop() || '';
  const words = last.replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  if (words.some((w) => TOOL_SAFE.has(w))) return { ...out, irreversible: false };
  for (const cat of Object.keys(TOOL_VERBS)) {
    const hit = words.find((w) => TOOL_VERBS[cat].includes(w));
    if (hit) { out.categories.push(cat); out.matched.push(`${hit} (${last})`); }
  }
  return { ...out, irreversible: out.categories.length > 0 };
}

// classifyTool(tool_name, tool_input) → { categories, matched, irreversible }
function classifyTool(toolName, toolInput) {
  const name = String(toolName || '');
  if (name === 'Bash') return classifyCommand(toolInput && toolInput.command);
  if (name.startsWith('mcp__')) return classifyToolName(name);
  return { categories: [], matched: [], irreversible: false };   // local edits/reads: reversible
}

// ---------------------------------------------------------------------------
// The hook
// ---------------------------------------------------------------------------

function logFile() { return process.env.CONDUCTOR_GATE_LOG || path.join(os.homedir(), '.conductor', 'gate.jsonl'); }

function audit(rec) {
  try {
    const f = logFile();
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.appendFileSync(f, JSON.stringify({ ts: new Date().toISOString(), ...rec }) + '\n');
  } catch { /* the audit trail is best-effort; never fail the hook over it */ }
}

function summarize(toolName, toolInput) {
  const t = toolName === 'Bash' ? String((toolInput && toolInput.command) || '') : toolName;
  return t.length > 200 ? t.slice(0, 197) + '…' : t;
}

// handleHook(payload) → the JSON to print, or null for "no verdict".
function handleHook(payload) {
  if (!payload || typeof payload !== 'object' || typeof payload.tool_name !== 'string') return null;
  const event = payload.hook_event_name || 'PreToolUse';
  const c = classifyTool(payload.tool_name, payload.tool_input);
  if (!c.irreversible) return null;
  const base = { session: payload.session_id || null, cwd: payload.cwd || null, tool: payload.tool_name, categories: c.categories, matched: c.matched, action: summarize(payload.tool_name, payload.tool_input) };
  if (event === 'PostToolUse') { audit({ event: 'ran', ...base }); return null; }   // it ran → a human let it through
  if (event !== 'PreToolUse') return null;
  audit({ event: 'gated', ...base });
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'ask',
      permissionDecisionReason: `Conductor gate: irreversible (${c.categories.join(', ')}) — ${c.matched.join('; ')}. This one is your call.`,
    },
  };
}

// ---------------------------------------------------------------------------
// install / uninstall — one PreToolUse + one PostToolUse entry, idempotent, with a backup.
// ---------------------------------------------------------------------------

const MATCHER = 'Bash|mcp__.*';
const HOOK_CMD = `node "${path.join(__dirname, 'gate.js')}"`;
const isOurs = (h) => h && typeof h.command === 'string' && (h.command === HOOK_CMD || /conductor[^"\s]*[\\/]gate\.js"?\s*$/.test(h.command));
function settingsFile() { return process.env.CONDUCTOR_GATE_SETTINGS || path.join(os.homedir(), '.claude', 'settings.json'); }
function snippet() {
  const entry = { matcher: MATCHER, hooks: [{ type: 'command', command: HOOK_CMD }] };
  return { hooks: { PreToolUse: [entry], PostToolUse: [entry] } };
}

function stripOurs(settings) {
  let removed = 0;
  for (const ev of ['PreToolUse', 'PostToolUse']) {
    const list = settings.hooks && Array.isArray(settings.hooks[ev]) ? settings.hooks[ev] : null;
    if (!list) continue;
    for (const entry of list) {
      if (!entry || !Array.isArray(entry.hooks)) continue;
      const before = entry.hooks.length;
      entry.hooks = entry.hooks.filter((h) => !isOurs(h));
      removed += before - entry.hooks.length;
    }
    settings.hooks[ev] = list.filter((e) => !(e && Array.isArray(e.hooks) && e.hooks.length === 0));
    if (!settings.hooks[ev].length) delete settings.hooks[ev];
  }
  if (settings.hooks && !Object.keys(settings.hooks).length) delete settings.hooks;
  return removed;
}

function install(remove) {
  const f = settingsFile();
  let settings = {}; let existed = false;
  if (fs.existsSync(f)) {
    existed = true;
    try { settings = JSON.parse(fs.readFileSync(f, 'utf8')); }
    catch (e) { return { ok: false, error: `${f} is not valid JSON (${e.message}) — fix it or use "conductor gate snippet"` }; }
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return { ok: false, error: `${f} is not a JSON object` };
  }
  const removed = stripOurs(settings);
  if (remove && !removed) return { ok: true, changed: false, file: f };
  if (!remove) {
    settings.hooks = settings.hooks || {};
    for (const [ev, entries] of Object.entries(snippet().hooks)) settings.hooks[ev] = [...(settings.hooks[ev] || []), ...entries];
  }
  let backup = null;
  if (existed) { backup = `${f}.bak-conductor-gate`; fs.copyFileSync(f, backup); }
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(settings, null, 2) + '\n');
  return { ok: true, changed: true, file: f, backup };
}

function readLog(n) {
  let text; try { text = fs.readFileSync(logFile(), 'utf8'); } catch { return []; }
  const rows = [];
  for (const line of text.split('\n')) { if (!line.trim()) continue; try { rows.push(JSON.parse(line)); } catch { /* skip */ } }
  return n > 0 ? rows.slice(-n) : rows;
}

function main(argv) {
  const sub2 = argv[0] || '';
  if (sub2 === 'install' || sub2 === 'uninstall') {
    const r = install(sub2 === 'uninstall');
    if (!r.ok) { console.error('conductor gate: ' + r.error); process.exit(1); }
    if (!r.changed) console.log(`conductor gate: nothing to remove in ${r.file}`);
    else console.log(`conductor gate: ${sub2 === 'install' ? 'installed in' : 'removed from'} ${r.file}${r.backup ? `\n  backup: ${r.backup}` : ''}\n  ${sub2 === 'install' ? 'Open a new Claude Code session (or /hooks) to pick it up.' : ''}`);
    return;
  }
  if (sub2 === 'snippet') { console.log(JSON.stringify(snippet(), null, 2)); return; }
  if (sub2 === 'check') {
    const c = classifyCommand(argv.slice(1).join(' '));
    console.log(c.irreversible ? `GATED  (${c.categories.join(', ')})  ${c.matched.join('; ')}` : 'pass   no irreversible action found');
    process.exit(c.irreversible ? 2 : 0);
  }
  if (sub2 === 'log') {
    const i = argv.indexOf('-n'); const n = i >= 0 ? parseInt(argv[i + 1], 10) : 20;
    const rows = readLog(Number.isFinite(n) ? n : 20);
    if (!rows.length) { console.log(`conductor gate: no gated calls recorded yet (${logFile()})`); return; }
    for (const r of rows) console.log(`${r.ts}  ${String(r.event).padEnd(5)}  ${(r.categories || []).join(',').padEnd(14)}  ${r.action}`);
    return;
  }
  if (sub2 && sub2 !== 'hook') { console.error(`conductor gate: unknown subcommand "${sub2}" (install | uninstall | snippet | check | log)`); process.exit(1); }
  // hook mode: payload on stdin
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => { buf += d; });
  process.stdin.on('end', () => {
    let payload = null; try { payload = JSON.parse(buf); } catch { payload = null; }
    let out = null; try { out = handleHook(payload); } catch { out = null; }
    if (out) process.stdout.write(JSON.stringify(out) + '\n');
    process.exit(0);
  });
}

if (require.main === module) main(process.argv.slice(2));
module.exports = { parseShell, classifyCommand, classifyToolName, classifyTool, handleHook, install, snippet, readLog };
