import fs from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';

const digest = token => createHash('sha256').update(token).digest('hex');

// The Hub is the only writer. A credential remembers a physical device, not a window.
export function clientCredentials(file) {
  let records = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  function save(id, device) {
    const next = { ...records, [id]: device };
    fs.writeFileSync(file + '.tmp', JSON.stringify(next), { mode: 0o600 });
    fs.renameSync(file + '.tmp', file);
    records = next;
  }
  return {
    issue() {
      const token = randomBytes(32).toString('base64url');
      save(digest(token), null);
      return token;
    },
    identify(token) {
      const id = digest(token);
      return Object.hasOwn(records, id) ? id : null;
    },
    device(id) { return records[id]; },
    remember(id, device, receipt) {
      if (id && device && receipt.ok && !receipt.replayed &&
          receipt.attempt === 1 && (receipt.operation_id || receipt.status === 'queued') &&
          records[id] !== device) save(id, device);
    },
  };
}
