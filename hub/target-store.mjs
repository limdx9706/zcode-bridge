// 目标配对存储（DEV-04）：按"账号::设备 MID::窗口连接 SID"分组保存多套远控配对。
// - 身份来自配对链接里的 sid/mid（parseLink），展示名不参与身份。
// - 兼容旧版单凭据文件 credentials.json：首次加载即迁移为 targets.json 的一个目标并设为默认。
// - 默认目标 = 首个登记的目标（旧 API / Codex 通道沿用默认目标，显式绑定可覆盖；手机的选择不改默认）。
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { parseLink } = require('../vendor/codex-mobile-bridge/zcode-official/link.cjs');

export const targetRefOf = ({ accountId, deviceMid, deviceSid }) => `${accountId}::${deviceMid}::${deviceSid}`;

/** 从配对凭据推导目标身份；链接不合法返回 null。 */
export function identityOfCredentials(creds) {
  let parsed;
  try { parsed = parseLink(creds?.link); } catch { return null; }
  if (!parsed?.sid || !parsed?.mid) return null;
  const accountId = `${creds.provider}:${creds.name ?? ''}`;
  return { accountId, deviceMid: parsed.mid, deviceSid: parsed.sid, ref: targetRefOf({ accountId, deviceMid: parsed.mid, deviceSid: parsed.sid }) };
}

const PROTOCOL = 'https://zcode.z.ai';
const PROVIDERS = ['zai', 'zai_cn', 'bigmodel'];

/** 校验一条配对凭据；返回 { error } 或 { creds }。 */
export function validateCredentials(body) {
  const { jwt, provider, name, link } = body || {};
  if (typeof jwt !== 'string' || !jwt || jwt.length > 16384 || /\s/.test(jwt) || !PROVIDERS.includes(provider)) {
    return { error: 'invalid-credentials' };
  }
  if (typeof link !== 'string' || !link.startsWith(`${PROTOCOL}/remote/v4?`)) return { error: 'invalid-link' };
  if (!identityOfCredentials({ jwt, provider, name, link })) return { error: 'invalid-link' };
  return { creds: { jwt, provider, name: String(name ?? ''), link, savedAt: Date.now() } };
}

export function createTargetStore({ file, legacyFile = null }) {
  const writeFile = target => {
    const temporary = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(target, null, 2), { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, file);
  };
  const readFile = name => {
    try { return JSON.parse(fs.readFileSync(name, 'utf8')); } catch { return null; }
  };

  let data = readFile(file);
  if (!data || !Array.isArray(data.order)) {
    data = { version: 2, order: [], targets: {} };
    // 旧版单凭据迁移：credentials.json → 一个目标（默认）
    const legacy = legacyFile ? readFile(legacyFile) : null;
    if (legacy?.jwt && legacy?.link) {
      const identity = identityOfCredentials(legacy);
      if (identity) {
        data.order.push(identity.ref);
        data.targets[identity.ref] = { ...legacy };
        writeFile(data);
      }
    }
  }
  const persist = () => writeFile(data);

  return {
    /** 全部目标（按登记顺序）：[{ ref, accountId, deviceMid, deviceSid, creds }] */
    list() {
      return data.order.filter(ref => data.targets[ref]).map(ref => {
        const creds = data.targets[ref];
        const identity = identityOfCredentials(creds);
        return { ref, accountId: identity.accountId, deviceMid: identity.deviceMid, deviceSid: identity.deviceSid, creds };
      });
    },
    get(ref) {
      const creds = ref && data.targets[ref];
      return creds ? { ref, ...identityOfCredentials(creds), creds } : null;
    },
    /** 按设备身份反查（页面 URL 的 sid/mid）。同 MID 多 SID 各为目标；未登记返回 null。 */
    findByDevice(deviceSid, deviceMid) {
      return this.list().find(target => target.deviceSid === deviceSid && (deviceMid === undefined || target.deviceMid === deviceMid)) ?? null;
    },
    defaultRef() {
      return data.order.find(ref => data.targets[ref]) ?? null;
    },
    /** 新增或更新配对；首个目标自动成为默认。返回 { ref, isNew, defaultRef }。 */
    put(creds) {
      const identity = identityOfCredentials(creds);
      if (!identity) throw Object.assign(new Error('invalid-link'), { code: 'invalid-link' });
      const isNew = !data.targets[identity.ref];
      data.targets[identity.ref] = { ...creds };
      if (isNew) data.order.push(identity.ref);
      persist();
      return { ref: identity.ref, isNew, defaultRef: this.defaultRef() };
    },
    remove(ref) {
      if (!data.targets[ref]) return false;
      delete data.targets[ref];
      data.order = data.order.filter(item => item !== ref);
      persist();
      return true;
    },
    setDefault(ref) {
      if (!data.targets[ref]) return false;
      data.order = [ref, ...data.order.filter(item => item !== ref)];
      persist();
      return true;
    },
  };
}
