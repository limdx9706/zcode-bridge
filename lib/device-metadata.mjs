// R20-A：设备别名持久化——hub（DATA_DIR/device-metadata.json）与 direct（home/device-metadata.json）
// 共用同一实现。version=1；devices 以 device_ref 为键：
//   { accountId, deviceMid, alias, revision, updatedAt }
// alias 可为 null；从未保存的设备 revision=0，首次成功写入为 1，此后递增；相同 alias 重复写入
// 幂等（revision 不变）。别名按账号+MID：重开窗口/换 SID 沿用，不同账号隔离。
// 原子持久化：目录 0700、文件 0600、随机临时文件+rename、出错清理临时文件。
// 跨进程短写锁：相邻 .lock 目录原子 mkdir 占位；锁内重新读文件后改写（不用进程启动缓存覆盖
// 其他设备的更新）；崩溃遗留锁仅在同机 PID 已不存在时回收；缺 owner 超过宽限才回收；
// 等待用异步定时（不阻塞 MCP 事件循环），上限 5s → metadata-busy。
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { deviceRefOf } from './device-directory.mjs';

const LOCK_POLL_MS = 50;
const DEFAULT_LOCK_WAIT_MS = 5_000;
const DEFAULT_NO_OWNER_GRACE_MS = 30_000; // 锁目录存在但 owner 文件缺失（owner 尚未写完）的回收宽限

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** 同机 PID 存活检查：ESRCH=不存在（可回收）；EPERM=存在但无权限（不可回收）。 */
const pidAlive = pid => {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error?.code === 'EPERM'; }
};

const errorOf = (code, message, extra = {}) =>
  Object.assign(new Error(message), { code, ...extra });

export function createDeviceMetadata({
  file,
  now = Date.now,
  lockWaitMs = DEFAULT_LOCK_WAIT_MS,
  noOwnerGraceMs = DEFAULT_NO_OWNER_GRACE_MS,
} = {}) {
  const dir = path.dirname(file);
  const lockDir = `${file}.lock`;
  const ownerFile = path.join(lockDir, 'owner.json');
  const ownerToken = randomBytes(8).toString('hex');

  const readData = () => {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch (error) {
      if (error?.code === 'ENOENT') return { version: 1, devices: {} };
      throw errorOf('metadata-corrupt', `设备元数据文件不可读（保留原文件）：${file}（${error?.code ?? error}）`);
    }
    try {
      const data = JSON.parse(text);
      if (!data || typeof data !== 'object' || data.version !== 1 ||
          !data.devices || typeof data.devices !== 'object' || Array.isArray(data.devices)) {
        throw new Error('shape');
      }
      return data;
    } catch {
      throw errorOf('metadata-corrupt', `设备元数据文件损坏（保留原文件，未改写）：${file}`);
    }
  };

  const writeData = data => {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const temporary = path.join(dir, `.${path.basename(file)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
    let written = false;
    try {
      fs.writeFileSync(temporary, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
      fs.renameSync(temporary, file);
      written = true;
    } finally {
      if (!written) { try { fs.unlinkSync(temporary); } catch { /* 已不存在 */ } }
    }
  };

  const readOwner = () => {
    try { return JSON.parse(fs.readFileSync(ownerFile, 'utf8')); } catch { return null; }
  };

  /** 占锁（异步轮询等待，不阻塞事件循环）。崩溃遗留锁（PID 已不存在）与缺 owner 超宽限的锁可回收；
   *  活锁（owner 进程还活着）只等：超时 metadata-busy，绝不单凭等待超时删活锁。
   *  锁目录本身的创建/写失败（权限等）归 metadata-write-failed——改名写入失败不能提前显示成功。 */
  async function acquireLock() {
    const deadline = Date.now() + lockWaitMs;
    let ownerMissingSince = null;
    for (;;) {
      let acquired = false;
      try {
        fs.mkdirSync(lockDir); // 原子占位：目录存在即被占（EEXIST）
        fs.writeFileSync(ownerFile, JSON.stringify({ pid: process.pid, token: ownerToken, createdAt: Date.now() }), { mode: 0o600 });
        acquired = true;
      } catch (error) {
        if (error?.code !== 'EEXIST') {
          throw errorOf('metadata-write-failed', `设备元数据写入失败（无法占锁）：${error?.code ?? error?.message ?? error}`);
        }
      }
      if (acquired) return;
      const owner = readOwner();
      let reclaim = false;
      if (owner && Number.isInteger(owner.pid)) {
        reclaim = !pidAlive(owner.pid); // 崩溃遗留：同机 PID 已不存在
        ownerMissingSince = null;
      } else {
        // owner 尚未写完：等短暂初始化；缺 owner 超过宽限才回收
        ownerMissingSince ??= Date.now();
        reclaim = Date.now() - ownerMissingSince >= noOwnerGraceMs;
      }
      if (reclaim) {
        try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch { /* 并发竞态：下轮重试 */ }
        ownerMissingSince = null;
        continue;
      }
      if (Date.now() >= deadline) {
        throw errorOf('metadata-busy', '设备元数据忙：另一进程持有写锁，稍后重试');
      }
      await sleep(LOCK_POLL_MS);
    }
  }

  /** 释放锁：只删本次 owner（token 不匹配说明锁已被回收并被他人占用，不动）。 */
  function releaseLock() {
    const owner = readOwner();
    if (!owner || owner.token !== ownerToken || owner.pid !== process.pid) return;
    try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch { /* 已被并发回收 */ }
  }

  return {
    /** 单条读取（无锁只读；原子 rename 保证读者看到完整旧值或新值）。损坏抛 metadata-corrupt。 */
    get(accountId, deviceMid) {
      const entry = readData().devices[deviceRefOf(accountId, deviceMid)];
      return entry ?? null;
    },
    getByRef(deviceRef) {
      if (typeof deviceRef !== 'string') return null;
      return Object.values(readData().devices).find(entry => deviceRefOf(entry.accountId, entry.deviceMid) === deviceRef) ?? null;
    },
    /** 全量条目（宇宙合并用）。损坏抛 metadata-corrupt（调用方自行兜底）。 */
    list() {
      return Object.values(readData().devices);
    },
    /**
     * 设置/清除别名（写锁内：重新读文件 → 校验乐观锁 → 改写 → 释放）。
     * if_revision：非负安全整数；与当前 revision 不符 → metadata-conflict（带当前值）。
     * 返回 { device_ref, accountId, deviceMid, alias, revision, unchanged }。
     */
    async setAlias({ accountId, deviceMid, alias, ifRevision }) {
      if (ifRevision !== undefined && (!Number.isSafeInteger(ifRevision) || ifRevision < 0)) {
        throw errorOf('invalid-arguments', 'if_revision 必须是非负安全整数');
      }
      if (alias !== null && typeof alias !== 'string') {
        throw errorOf('invalid-arguments', 'alias 必须是字符串或 null（清除）');
      }
      await acquireLock();
      try {
        const data = readData(); // 锁内重新读：不能用进程启动缓存覆盖其他设备的更新
        const deviceRef = deviceRefOf(accountId, deviceMid);
        const existing = data.devices[deviceRef] ?? null;
        const currentRevision = existing?.revision ?? 0;
        if (ifRevision !== undefined && ifRevision !== currentRevision) {
          throw errorOf('metadata-conflict',
            `revision 冲突：当前 ${currentRevision}，请求基于 ${ifRevision}；先读当前值再提交`,
            { current: { alias: existing?.alias ?? null, revision: currentRevision } });
        }
        if (existing && existing.alias === alias) {
          return { device_ref: deviceRef, accountId, deviceMid, alias, revision: currentRevision, unchanged: true };
        }
        const revision = currentRevision + 1;
        data.devices[deviceRef] = { accountId, deviceMid, alias, revision, updatedAt: now() };
        try { writeData(data); } catch (error) {
          // 写失败不提前显示成功；原文件未被 rename 破坏（临时文件已清理）
          throw errorOf('metadata-write-failed', `设备元数据写入失败：${error?.message ?? error}`);
        }
        return { device_ref: deviceRef, accountId, deviceMid, alias, revision, unchanged: false };
      } finally { releaseLock(); }
    },
  };
}
