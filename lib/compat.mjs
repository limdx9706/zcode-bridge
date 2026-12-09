// 0.8.2 U5：桌面端协议兼容性表与版本比较（单一事实，bridge 回执与 upgrade 共用）。
// 协议对着 ZCode 4.1.x / 4.2.x 验证；新 minor 上线时在此登记。

/** 桌面端 major.minor → 兼容状态。不在表内但主版本相同 → unverified；主版本不同 → unsupported。 */
export const SUPPORTED_DESKTOP = { '4.1': 'supported', '4.2': 'supported' };

/** '4.2.0' → '4.2'；无法解析 → null。 */
export const desktopMajorMinor = version => {
  const match = /^(\d+)\.(\d+)(?:\.\d+)?/.test(String(version ?? '').trim())
    ? String(version).trim().match(/^(\d+)\.(\d+)/)
    : null;
  return match ? `${match[1]}.${match[2]}` : null;
};

/** 桌面版本 → supported | unverified | unsupported | unknown（从未连上/版本未知）。 */
export const desktopCompatibility = version => {
  if (!version) return 'unknown';
  const key = desktopMajorMinor(version);
  if (!key) return 'unknown';
  const entry = SUPPORTED_DESKTOP[key];
  if (entry) return entry;
  const sameMajor = key.split('.')[0] === (desktopMajorMinor(Object.keys(SUPPORTED_DESKTOP)[0]) ?? '').split('.')[0]
    || Object.keys(SUPPORTED_DESKTOP).some(k => k.split('.')[0] === key.split('.')[0]);
  return sameMajor ? 'unverified' : 'unsupported';
};

/** semver 比较（忽略 prerelease 后缀；无法解析按 0）：a<b → -1，a>b → 1，相等 → 0。 */
export const compareVersions = (a, b) => {
  const parse = v => String(v ?? '').trim().match(/^(\d+)\.(\d+)(?:\.(\d+))?/)?.slice(1).map(n => Number(n ?? 0)) ?? [0, 0, 0];
  const [a1, a2, a3] = parse(a);
  const [b1, b2, b3] = parse(b);
  if (a1 !== b1) return a1 < b1 ? -1 : 1;
  if (a2 !== b2) return a2 < b2 ? -1 : 1;
  if (a3 !== b3) return a3 < b3 ? -1 : 1;
  return 0;
};

/**
 * 本地仓库版本 vs hub 部署版本：是否值得执行 upgrade（部署把本地代码推上服务器）。
 * 相等 → up-to-date（F4）；无法按 semver 比较的不同版本串 → local-different（F4）；
 * hub 更新 → local-older（提示不要降级，先升级本地仓库）；本地更新 → 可部署。
 */
export const updateStatus = (localVersion, hubVersion) => {
  if (!hubVersion) return { updateAvailable: false, updateAvailableReason: 'hub-unreachable' };
  if (String(localVersion) === String(hubVersion)) return { updateAvailable: false, updateAvailableReason: 'up-to-date' };
  const semverLike = value => /^\d+\.\d+(\.\d+)?/.test(String(value ?? '').trim());
  if (!semverLike(localVersion) || !semverLike(hubVersion)) {
    return { updateAvailable: true, updateAvailableReason: 'local-different' };
  }
  const cmp = compareVersions(localVersion, hubVersion);
  if (cmp > 0) return { updateAvailable: true, updateAvailableReason: 'local-newer' };
  if (cmp < 0) return { updateAvailable: true, updateAvailableReason: 'local-older' };
  return { updateAvailable: false, updateAvailableReason: 'up-to-date' };
};
