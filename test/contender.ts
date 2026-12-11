import { ApprovalKit } from '@koreshield/approvalkit';
import { SqliteApprovalStore } from '@koreshield/approvalkit/sqlite';
import { action } from './fixture.ts';

const [path, id, mode] = process.argv.slice(2);
if (!path || !id) throw new Error('Missing worker arguments');
const store = new SqliteApprovalStore(path);
const kit = new ApprovalKit(store);
process.send?.('ready');
process.once('message', () => {
  void (async () => {
    try {
      const result = mode === 'revoke'
        ? await kit.revoke(id, action.tenant)
        : await kit.consume(id, action);
      if (mode === 'crash' && result.ok) process.exit(17);
      process.send?.({ ok: result.ok, mode });
    } finally {
      store.close();
      process.disconnect?.();
    }
  })().catch(() => process.exit(1));
});
