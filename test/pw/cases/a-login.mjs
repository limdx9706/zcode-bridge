// 5.1 登录与连接入口（DEV-11、DEV-13、DEV-16）
// 正式步骤只做可见 UI 操作：不注入 store、不调内部 handler、不 force 点击。
const GATE = { heading: 'ZCode 远程', textbox: '手机令牌', connect: /连接/ };

export default [
  {
    id: 'PW-A01', env: '两者；干净 context，无令牌', modes: ['controlled', 'live-desktop'], devId: 'DEV-11/13/16',
    setup: '全新浏览器 context（无 localStorage 令牌）',
    summary: '打开站点，观察登录，输入有效手机令牌并点连接',
    expected: '进入设备/项目入口；令牌输入与错误态正确；不经过内部 store 注入',
    async fn(t) {
      const { page } = t;
      await t.login(undefined, { token: null, expectDevice: false }); // 只打开站点，不预填
      await page.getByRole('heading', { name: GATE.heading }).waitFor({ timeout: 15_000 });
      const tokenBox = page.getByRole('textbox', { name: GATE.textbox });
      await tokenBox.waitFor();
      const connect = page.getByRole('button', { name: GATE.connect });
      if (!(await connect.isDisabled())) throw new Error('空令牌时"连接"应为禁用');
      t.ev.observe('gate.空输入时连接禁用', true);
      t.ev.observe('gate.输入框类型', await tokenBox.getAttribute('type')); // password：不回显令牌
      await t.shot('01-login-gate');
      await t.a11y('01-login-gate');

      await tokenBox.fill(t.loginToken);
      if (await connect.isDisabled()) throw new Error('填入令牌后"连接"应可点');
      await t.shot('02-token-filled');
      await connect.tap();
      await page.mouse.move(0, 0);
      t.ev.action('点击连接');
      await page.getByRole('heading', { name: '选择电脑' }).waitFor({ timeout: 40_000 });
      t.ev.observe('device.heading', await page.getByRole('heading', { name: '选择电脑' }).innerText());
      const onlineHeading = await page.getByRole('heading', { name: /在线/ }).innerText().catch(() => '');
      t.ev.observe('device.onlineHeading', onlineHeading);
      await t.shot('03-device-list');
      await t.a11y('03-device-list');

      // 不经内部 store 注入：令牌只经输入框键入（上面 fill），页面跳转全部由点击触发
      await t.openDevice();
      await t.shot('04-home');
      await t.a11y('04-home');
      t.ev.observe('home.url', page.url().replace(/token=[^&]+/, 'token=***'));
      t.ev.observe('console.pageerrors', t.record.pageerrors.length);
      t.ev.observe('console.errors(非CORS)', t.record.console.filter(c => c.type === 'error' && !/client\/configs|ERR_FAILED/.test(c.text)).length);
      if (t.record.pageerrors.length) throw new Error(`页面异常 ${t.record.pageerrors.length} 条：${t.record.pageerrors[0]}`);
    },
    async live(t) { await this.fn(t); },
  },
  {
    id: 'PW-A02', env: '受控；登录页', modes: ['controlled'], devId: 'DEV-11/13',
    setup: '全新 context；hub 可达',
    summary: '空输入、错误令牌分别提交，再填有效值',
    expected: '空值不提交；错误有明确提示且可修正；成功可继续，非永久 busy',
    async fn(t) {
      const { page } = t;
      await t.login(undefined, { token: null, expectDevice: false }); // 只打开站点，不预填
      const tokenBox = page.getByRole('textbox', { name: GATE.textbox });
      const connect = page.getByRole('button', { name: GATE.connect });
      await tokenBox.waitFor();

      // 空输入：按钮禁用、回车也不提交
      if (!(await connect.isDisabled())) throw new Error('空输入时连接按钮应禁用');
      await tokenBox.press('Enter');
      await page.waitForTimeout(600);
      if (!(await page.getByRole('heading', { name: GATE.heading }).isVisible())) throw new Error('空输入不应离开登录门');
      t.ev.observe('empty.notSubmitted', true);
      await t.shot('01-empty-not-submitted');

      // 错误令牌：明确提示、可修正、非永久 busy
      await tokenBox.fill('wrong-token-' + 'x'.repeat(40));
      await connect.tap();
      const errorText = page.locator('p.text-red-500');
      await errorText.waitFor({ timeout: 15_000 });
      const message = (await errorText.innerText()).trim();
      t.ev.observe('wrong.errorText', message);
      if (!/令牌/.test(message)) throw new Error(`错误提示应说明令牌问题，实际：${message}`);
      await t.shot('02-wrong-token-error');
      await t.a11y('02-wrong-token-error');
      const busyAfterError = await connect.innerText();
      if (/连接中/.test(busyAfterError)) throw new Error('错误后不应停在 busy');
      t.ev.observe('wrong.busyCleared', busyAfterError);

      // 修正为有效令牌：可继续
      await tokenBox.fill(t.loginToken);
      await connect.tap();
      await page.getByRole('heading', { name: '选择电脑' }).waitFor({ timeout: 40_000 });
      if (await errorText.count()) throw new Error('成功后不应残留错误提示');
      t.ev.observe('fixed.enteredDeviceList', true);
      await t.shot('03-recovered');
    },
  },
  {
    id: 'PW-A03', env: '两者；全新页面会话', modes: ['controlled', 'live-desktop'], devId: 'DEV-11/16',
    setup: '准备阶段取得私密链接（zcode-remote phone-link：hub/#token=<手机令牌>）；全新 context',
    summary: '正式导航打开私密链接，再刷新',
    expected: '按既有设计登录；地址片段被清理；刷新不会重复命令或丢失有效身份',
    async fn(t) {
      const { page } = t;
      const privateLink = `${t.baseUrl}/#token=${t.loginToken}`;
      t.ev.action('导航到私密链接（片段携带令牌）');
      await page.goto(privateLink, { waitUntil: 'domcontentloaded' });
      await page.getByRole('heading', { name: '选择电脑' }).waitFor({ timeout: 40_000 });
      const urlAfter = page.url();
      t.ev.observe('url.afterLogin', urlAfter);
      if (urlAfter.includes('#') || urlAfter.includes('token=')) throw new Error(`地址片段应被清理：${urlAfter}`);
      t.ev.observe('fragment.cleared', true);
      await t.shot('01-private-link-logged-in');

      // 刷新：身份仍在（不回登录门），且没有因刷新重复发任何命令
      const commandsBefore = t.stack?.state.commands.filter(e => e?.type === 'sendText').length ?? 0;
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.getByRole('heading', { name: '选择电脑' }).waitFor({ timeout: 40_000 });
      if (await page.getByRole('heading', { name: GATE.heading }).count()) throw new Error('刷新后不应回到登录门');
      t.ev.observe('refresh.stillLoggedIn', true);
      const commandsAfter = t.stack?.state.commands.filter(e => e?.type === 'sendText').length ?? 0;
      t.ev.observe('refresh.commandsDelta', commandsAfter - commandsBefore);
      if (commandsAfter !== commandsBefore) throw new Error('刷新不应重复发送命令');
      await t.shot('02-after-refresh');

      // 页面已打开时再贴一条新私密链接：只触发 hashchange，捕到后重载并重新初始化（main.tsx 行为）
      await page.goto(`${t.baseUrl}/#token=${t.loginToken}`, { waitUntil: 'domcontentloaded' });
      await page.getByRole('heading', { name: '选择电脑' }).waitFor({ timeout: 40_000 });
      if (page.url().includes('token=')) throw new Error('hashchange 捕获后片段应被抹掉');
      t.ev.observe('hashchange.recaptured', true);
      await t.shot('03-hashchange-recaptured');
    },
    async live(t) { await this.fn(t); },
  },
];
