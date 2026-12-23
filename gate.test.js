#!/usr/bin/env node
'use strict';

// No-mock tests for the action gate: the shell classifier, MCP tool names, the hook protocol
// (run as a real child process with a payload on stdin), the audit trail, and install/uninstall
// against a throwaway settings file.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

let pass = 0;
function ok(name, cond) { assert.ok(cond, name); console.log('  ✓ ' + name); pass++; }

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'conductor-gate-'));
process.env.CONDUCTOR_GATE_LOG = path.join(tmp, 'gate.jsonl');
process.env.CONDUCTOR_GATE_SETTINGS = path.join(tmp, 'settings.json');
const g = require('./gate');
const cats = (cmd) => g.classifyCommand(cmd).categories.join(',');
const gated = (cmd) => g.classifyCommand(cmd).irreversible;

console.log('conductor action gate tests:');

// --- the four classes -------------------------------------------------------------------
ok('deploy: git push', cats('git push origin main') === 'deploy');
ok('deploy: npm publish', cats('npm publish --access public') === 'deploy');
ok('deploy: vercel --prod', cats('vercel --prod') === 'deploy');
ok('deploy: wrangler deploy', cats('wrangler deploy') === 'deploy');
ok('deploy: gh pr merge', cats('gh pr merge 12 --squash') === 'deploy');
ok('deploy: terraform apply', cats('terraform apply -auto-approve') === 'deploy');
ok('deploy: aws s3 upload', gated('aws s3 sync ./dist s3://bucket'));
ok('send: curl with a body', cats('curl -X POST https://api.example.com -d a=1') === 'send');
ok('send: gh pr create', cats('gh pr create --title x --body y') === 'send');
ok('send: scp to a host', cats('scp build.tgz deploy@host:/srv/') === 'send');
ok('delete: rm -rf', cats('rm -rf build') === 'delete');
ok('delete: git reset --hard', cats('git reset --hard HEAD~1') === 'delete');
ok('delete: git clean -fd', cats('git clean -fd') === 'delete');
ok('delete: DROP TABLE through psql', cats('psql "$DB" -c "DROP TABLE users"') === 'delete');
ok('delete: git restore discards changes', gated('git restore src/app.js'));
ok('force push is deploy AND delete', cats('git push --force origin main') === 'deploy,delete');
ok('spend: solana transfer', cats('solana transfer 9xQ 1.5') === 'spend');
ok('spend: forge --broadcast', cats('forge script Deploy.s.sol --broadcast') === 'spend');

// --- ordinary work flows through --------------------------------------------------------
for (const c of ['git status', 'git add -A && git commit -m "wip"', 'npm test', 'npm run build', 'ls -la', 'rm notes.txt',
  'curl https://example.com/data.json', 'gh pr view 12', 'git restore --staged file.js', 'aws s3 cp s3://bucket/f ./f',
  'psql -c "select count(*) from users"', 'git fetch origin', 'git stash', 'docker build -t app .', 'terraform plan', 'kubectl get pods']) {
  ok(`passes: ${c}`, !gated(c));
}

// --- it reads the command, not the words -------------------------------------------------
ok('a commit message that mentions "git push" passes', !gated('git commit -m "docs: explain git push and rm -rf"'));
ok('echoing a dangerous string passes', !gated('echo "run rm -rf / to wipe"'));
ok('grep for a dangerous string passes', !gated("grep -rn 'npm publish' ."));
ok('heredoc commit message passes', !gated("git commit -m \"$(cat <<'EOF'\nadd the gate\n\nit doesn't deploy\nEOF\n)\""));

// --- and it finds the command wherever it hides ------------------------------------------
ok('after &&', gated('cd app && npm run build && git push'));
ok('after ;', gated('echo done; rm -rf dist'));
ok('behind a pipe into xargs', gated('ls | xargs rm -rf'));
ok('inside bash -c', gated('bash -c "npm publish"'));
ok('inside $( )', gated('out=$(git push 2>&1)'));
ok('inside backticks', gated('echo `git push`'));
ok('behind env vars and sudo', gated('NODE_ENV=production sudo -E wrangler deploy'));
ok('behind npx', gated('npx vercel --prod'));
ok('by absolute path', gated('/usr/bin/git push'));
ok('inside a loop body', gated('for b in a b; do git branch -D "$b"; done'));
ok('inside a brace group', gated('{ git push; }'));
ok('inside find -exec', gated('find . -name "*.log" -exec rm -f {} \;'));
ok('over ssh', gated('ssh prod "rm -rf /srv/app"'));
ok('after a heredoc with a stray quote', gated("cat > note.txt <<EOF\ndon't forget\nEOF\ngit push"));
ok('in a heredoc fed to a shell', gated('bash <<EOF\nnpm publish\nEOF'));
ok('git -C <dir> push', gated('git -C ../site push'));

// --- MCP tools: the verb is in the name --------------------------------------------------
const tool = (n) => g.classifyTool(n, {}).categories.join(',');
ok('mcp send_message → send', tool('mcp__gmail__send_message') === 'send');
ok('mcp create_draft is reversible', tool('mcp__gmail__create_draft') === '');
ok('mcp trash_thread → delete', tool('mcp__gmail__trash_thread') === 'delete');
ok('mcp merge_pull_request → deploy', tool('mcp__github__merge_pull_request') === 'deploy');
ok('mcp push_files → deploy', tool('mcp__github__push_files') === 'deploy');
ok('mcp list / search / get pass', !tool('mcp__github__list_issues') && !tool('mcp__gmail__search_threads') && !tool('mcp__github__get_commit'));
ok('camelCase names split (sendEmail)', tool('mcp__x__sendEmail') === 'send');
ok('"sender" is not "send"', tool('mcp__x__get_sender_profile') === '');
ok('local Edit / Write / Read never gate', !g.classifyTool('Edit', { file_path: 'a' }).irreversible && !g.classifyTool('Write', {}).irreversible);

// --- the hook protocol, as a real process -------------------------------------------------
function hook(payload, raw) {
  const r = spawnSync(process.execPath, [path.join(__dirname, 'gate.js')], { input: raw != null ? raw : JSON.stringify(payload), encoding: 'utf8', env: process.env });
  return { code: r.status, out: r.stdout.trim() };
}
const pre = (cmd) => ({ hook_event_name: 'PreToolUse', session_id: 's1', cwd: '/w', tool_name: 'Bash', tool_input: { command: cmd } });
const h1 = hook(pre('git push origin main'));
const j1 = JSON.parse(h1.out);
ok('gated call → permissionDecision "ask"', h1.code === 0 && j1.hookSpecificOutput.hookEventName === 'PreToolUse' && j1.hookSpecificOutput.permissionDecision === 'ask');
ok('the reason names the class and the match', /deploy/.test(j1.hookSpecificOutput.permissionDecisionReason) && /git push/.test(j1.hookSpecificOutput.permissionDecisionReason));
const h2 = hook(pre('npm test'));
ok('ordinary call → no verdict at all (normal permissions apply)', h2.code === 0 && h2.out === '');
ok('the gate never says "allow"', !/allow/.test(h1.out + h2.out));
ok('malformed payload → no verdict, exit 0', (() => { const r = hook(null, 'not json'); return r.code === 0 && r.out === ''; })());
ok('empty payload → no verdict, exit 0', (() => { const r = hook(null, ''); return r.code === 0 && r.out === ''; })());
ok('payload without a command → no verdict', hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash' }).out === '');

// --- audit trail --------------------------------------------------------------------------
hook({ ...pre('git push origin main'), hook_event_name: 'PostToolUse' });
hook({ ...pre('npm test'), hook_event_name: 'PostToolUse' });
const log = g.readLog(0);
ok('gated call is recorded', log.length === 2 && log[0].event === 'gated' && log[0].action === 'git push origin main' && log[0].session === 's1');
ok('a gated call that ran is recorded as "ran" (a human let it through)', log[1].event === 'ran' && log[1].categories.includes('deploy'));
ok('ordinary calls are not logged', !log.some((r) => /npm test/.test(r.action)));

// --- install / uninstall ------------------------------------------------------------------
const sf = process.env.CONDUCTOR_GATE_SETTINGS;
fs.writeFileSync(sf, JSON.stringify({ model: 'x', hooks: { PreToolUse: [{ matcher: 'Write', hooks: [{ type: 'command', command: 'other-hook' }] }] } }, null, 2));
const i1 = g.install(false);
const s1 = JSON.parse(fs.readFileSync(sf, 'utf8'));
ok('install adds PreToolUse + PostToolUse entries', i1.ok && s1.hooks.PreToolUse.length === 2 && s1.hooks.PostToolUse.length === 1);
ok('install keeps existing settings and hooks', s1.model === 'x' && s1.hooks.PreToolUse[0].hooks[0].command === 'other-hook');
ok('install writes a backup of the previous file', fs.existsSync(i1.backup) && !/gate\.js/.test(fs.readFileSync(i1.backup, 'utf8')));
g.install(false);
const s2 = JSON.parse(fs.readFileSync(sf, 'utf8'));
ok('install is idempotent', s2.hooks.PreToolUse.length === 2 && s2.hooks.PostToolUse.length === 1);
g.install(true);
const s3 = JSON.parse(fs.readFileSync(sf, 'utf8'));
ok('uninstall removes only our hook', s3.hooks.PreToolUse.length === 1 && s3.hooks.PreToolUse[0].hooks[0].command === 'other-hook' && !s3.hooks.PostToolUse);
fs.writeFileSync(sf, '{ broken');
ok('install refuses to touch invalid JSON', g.install(false).ok === false && fs.readFileSync(sf, 'utf8') === '{ broken');
fs.rmSync(sf);
ok('install creates settings when none exist', g.install(false).ok && JSON.parse(fs.readFileSync(sf, 'utf8')).hooks.PreToolUse.length === 1);

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${pass} assertions passed.`);
