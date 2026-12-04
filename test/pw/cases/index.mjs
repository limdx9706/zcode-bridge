// 用例注册表：85 项固定用例（docs/MOBILE-NATIVE-PLAN.md 5.1～5.10）+ 功能盘点增补（PW-Xnn）。
// 每条：env（环境与初态）、setup（初态文字）、summary（操作）、expected（必须观察到的结果）、
// modes（受控=controlled；两者另含 live-desktop）、fn(t)（正式步骤：只做可见 UI 操作）。
import groupA from './a-login.mjs';
import groupB from './b-devices.mjs';
import groupC from './c-navigation.mjs';
import groupD from './d-input.mjs';
import groupE from './e-interaction.mjs';
import groupF from './f-realtime.mjs';
import groupG from './g-sharing.mjs';
import groupH from './h-recovery.mjs';
import groupI from './i-visual.mjs';
import groupJ from './j-entries.mjs';

export const cases = Object.fromEntries(
  [...groupA, ...groupB, ...groupC, ...groupD, ...groupE, ...groupF, ...groupG, ...groupH, ...groupI, ...groupJ]
    .map(row => [row.id, row]));
export const caseIds = Object.keys(cases);
