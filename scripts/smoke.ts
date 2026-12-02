import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChatSession, type SessionHost } from '../src/chatSession';
import { resolveDroidExecutable } from '../src/droidPath';

const cwd = mkdtempSync(join(tmpdir(), 'droid-smoke-'));
const exe = resolveDroidExecutable(undefined);
console.log('exe:', exe);

let session: ChatSession;
const host: SessionHost = {
  log: (m) => console.log('[log]', m),
  resolveExec: () => exe,
  getApiKey: async () => undefined,
  projectName: () => 'smoke',
  attention: (_s, kind) => {
    console.log('[attention]', kind);
    if (kind === 'approval') {
      setTimeout(() => {
        const perm = session.items.find((i) => i.kind === 'permission' && !i.resolved);
        if (perm && perm.kind === 'permission') {
          console.log('[approve]', JSON.stringify(perm.blocks).slice(0, 300), perm.options.map((o) => o.value));
          session.answerPermission(perm.requestId, perm.options[0].value);
        }
      }, 50);
    }
  },
  changed: (s) => console.log('[status]', s.info().status, s.info().title),
  items: () => undefined,
  persist: () => undefined,
  transcriptFile: (id) => join(cwd, id + '.json'),
};

session = new ChatSession(
  { id: 'smoke', cwd, title: 'New session', updatedAt: Date.now(), open: true, settings: { modelId: '', reasoningEffort: '', approval: 'ask' } },
  host,
);
async function main(): Promise<void> {
await session.send('Create hello.txt containing "hi", then run: echo done. Reply in one short sentence.', [], [], undefined);
console.log('--- items ---');
for (const i of session.items) {
  const brief = i.kind === 'tool' ? i.name + ' ' + i.status + ' parent=' + i.parentId : i.kind === 'permission' ? 'resolved=' + i.resolved : (i as any).text?.slice(0, 80);
  console.log(i.kind.padEnd(10), i.id.slice(0, 40).padEnd(42), brief);
}
writeFileSync(join(process.cwd(), 'scripts', 'smoke-transcript.json'), JSON.stringify(session.items));
console.log('info', JSON.stringify(session.info()));
await session.disposeProcess();
process.exit(0);
}
void main();
