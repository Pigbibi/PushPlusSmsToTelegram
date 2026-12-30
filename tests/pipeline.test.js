import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import {
  WORKFLOW_LEASED_PRESETS,
  extractSmsContent,
  findInterceptRule,
  htmlToText,
  interceptShouldSilence,
  interceptShouldStore,
  loadInterceptRules,
  messageMatchesRule,
  messageSourceIds,
  parsePushPlusUpdateTime,
  parseSmsFields,
} from '../src/pipeline.js';
import { buildTelegramText, splitTelegramText } from '../src/telegram-formatter.js';
import { adaptPushPlusWebhookPayload } from '../src/ingress.js';

test('converts PushPlus html to text', () => {
  const text = htmlToText('<p>验证码&#65306;406560&nbsp;</p><script>ignore()</script><div>发件号码:10001</div>');
  assert.equal(text.includes('验证码：406560'), true);
  assert.equal(text.includes('发件号码:10001'), true);
  assert.equal(text.includes('ignore'), false);
});

test('extracts sender and sent time', () => {
  const fields = parseSmsFields('发件号码: 10001\n发件时间: 2026/06/01 02:51:43');
  assert.deepEqual(fields, { sender: '10001', sentAt: '2026/06/01 02:51:43' });
});

test('extracts SMS content without PushPlus and device metadata', () => {
  const content = extractSmsContent([
    '标题：短信转发',
    '链接：https://www.pushplus.plus/shortMessage/example',
    '1',
    '发件号码: 18620803085',
    '发件时间: 2026/06/01 14:50:51',
    '#SMS',
    '本机号码: +8618519200015',
    '开机时长: 12:01:31',
    '运营商: 中国电信',
    '信号: -85dBm',
  ].join('\n'));
  assert.equal(content, '1');
});

test('builds concise Telegram HTML message with SMS content only', () => {
  const text = buildTelegramText({
    title: '短信转发',
    updateTime: '2026-06-01 02:51:44',
    text: [
      '标题：短信转发',
      '链接：https://www.pushplus.plus/shortMessage/example',
      '验证码：406560。',
      '发件号码: 10001',
      '发件时间: 2026/06/01 02:51:43',
      '#SMS',
      '本机号码: +8618519200015',
      '运营商: 中国电信',
    ].join('\n'),
  });
  assert.equal(text.includes('发件人：10001'), true);
  assert.equal(text.includes('发件时间：2026/06/01 02:51:43'), true);
  assert.equal(text.includes('发件时间：2026/06/01 02:51:43\n\n<b>短信内容：</b>'), true);
  assert.equal(text.includes('<b>短信内容：</b>'), true);
  assert.equal(text.includes('验证码：406560。'), true);
  assert.equal(text.includes('标题：'), false);
  assert.equal(text.includes('链接：'), false);
  assert.equal(text.includes('#SMS'), false);
  assert.equal(text.includes('本机号码'), false);
  assert.equal(text.includes('运营商'), false);
  assert.equal(text.includes('完整内容'), false);
  assert.equal(text.includes('短信时间：'), false);
});

test('splits long Telegram messages', () => {
  const chunks = splitTelegramText('a'.repeat(8001), 3900);
  assert.equal(chunks.length, 3);
  assert.equal(chunks.every(chunk => chunk.length <= 3900), true);
});

test('matches Beijing Telecom login SMS with optional preset interceptor', () => {
  const text = [
    '验证码：123456。尊敬的用户，感谢使用北京电信掌上营业厅。',
    '发件号码: 10001',
    '发件时间: 2026/06/01 08:00:01',
  ].join('\n');

  const rule = findInterceptRule({ title: '短信转发', text }, loadInterceptRules({
    SMS_INTERCEPT_PRESETS: 'telecom-claim-silent',
  }));
  assert.equal(rule.name, 'telecom-claim-login');
  assert.equal(rule.action, 'silence');
  assert.equal(interceptShouldSilence(rule), true);
  assert.equal(interceptShouldStore(rule), true);
});

test('matches Beijing Telecom confirmation SMS with preset product and plan checks', () => {
  const text = [
    '【办理提醒】尊敬的客户，您的验证码是：654321，号码18500000000于2026年06月01日在中国电信北京公司wap电子渠道办理互联网卡网龄享200分钟国内语音（方案编号：24BJ102053），立即生效，当月有效',
    '发件号码: 10001',
  ].join('\n');

  const matchingRule = findInterceptRule({ title: '短信转发', text }, loadInterceptRules({
    SMS_INTERCEPT_PRESETS: 'telecom-claim-silent',
    TELECOM_CONFIRM_PRODUCT_KEYWORD: '互联网卡网龄享200分钟国内语音',
    TELECOM_CONFIRM_PLAN_ID: '24BJ102053',
  }));
  const mismatchedRule = findInterceptRule({ title: '短信转发', text }, loadInterceptRules({
    SMS_INTERCEPT_PRESETS: 'telecom-claim-silent',
    TELECOM_CONFIRM_PLAN_ID: '24BJ999999',
  }));

  assert.equal(matchingRule.name, 'telecom-claim-confirm');
  assert.equal(mismatchedRule, null);
});

test('matches Beijing Telecom successful claim receipt from the service sender', () => {
  const text = [
    '【办理提醒】尊敬的客户，您已通过wap电子渠道成功办理测试语音包（方案编号TEST-PLAN），本月有效',
    '发件号码: 10000',
  ].join('\n');

  const matchingRule = findInterceptRule({ title: '短信转发', text }, loadInterceptRules({
    SMS_INTERCEPT_PRESETS: 'telecom-claim-silent',
    TELECOM_CONFIRM_PRODUCT_KEYWORD: '测试语音包',
    TELECOM_CONFIRM_PLAN_ID: 'TEST-PLAN',
  }));
  const mismatchedRule = findInterceptRule({ title: '短信转发', text }, loadInterceptRules({
    SMS_INTERCEPT_PRESETS: 'telecom-claim-silent',
    TELECOM_CONFIRM_PLAN_ID: 'OTHER-PLAN',
  }));

  assert.equal(matchingRule?.name, 'telecom-claim-success');
  assert.equal(interceptShouldSilence(matchingRule), true);
  assert.equal(interceptShouldStore(matchingRule), true);
  assert.equal(mismatchedRule, null);
});

test('does not match unrelated SMS with preset interceptor', () => {
  const text = '验证码：111111。您正在登录其他服务。\n发件号码: 10001';

  assert.equal(findInterceptRule({ title: '短信转发', text }, loadInterceptRules({
    SMS_INTERCEPT_PRESETS: 'telecom-claim-silent',
  })), null);
});

test('matches custom JSON intercept rule', () => {
  const rule = {
    name: 'bank-otp',
    action: 'silence',
    senderIncludes: '95588',
    textIncludesAll: ['验证码'],
  };

  assert.equal(messageMatchesRule('验证码：111111\n发件号码: 95588', rule), true);
  assert.equal(messageMatchesRule('余额变动提醒\n发件号码: 95588', rule), false);
  assert.equal(interceptShouldSilence(rule), true);
  assert.equal(interceptShouldStore(rule), false);
  assert.equal(interceptShouldSilence({ action: 'store' }), false);
  assert.equal(interceptShouldStore({ action: 'silence-store' }), true);
});

test('matches Guangdong SSO OTP with its built-in preset', () => {
  const rule = findInterceptRule({
    title: '短信转发',
    text: '广东政务服务统一身份认证验证码是123456\n发件号码: 10690000',
  }, loadInterceptRules({
    SMS_INTERCEPT_PRESETS: 'guangdong-sso-auth',
  }));

  assert.equal(rule?.name, 'guangdong-sso-auth');
  assert.equal(interceptShouldSilence(rule), true);
  assert.equal(interceptShouldStore(rule), true);
});

test('parses PushPlus local updateTime as UTC+8', () => {
  assert.equal(
    parsePushPlusUpdateTime('2026-06-01 12:30:45'),
    Date.UTC(2026, 5, 1, 4, 30, 45),
  );
});

test('parses numeric PushPlus timestamps in seconds and milliseconds', () => {
  assert.equal(parsePushPlusUpdateTime(1_780_295_445), 1_780_295_445_000);
  assert.equal(parsePushPlusUpdateTime(1_780_295_445_000), 1_780_295_445_000);
});

test('guangdong preset ignores the sender filter inside a workflow lease', async () => {
  const { interceptPresetRules } = await import('../src/pipeline.js');
  const env = { GUANGDONG_SMS_SENDER: '10086' };
  const message = {
    text: '【政务短信平台】本次短信验证码为243073，有效期5分钟，请勿泄露。省统一身份认证平台\n发件号码: 10686353020',
  };

  // Static configuration keeps the sender guard.
  const staticRules = interceptPresetRules('guangdong-sso-auth', env);
  assert.equal(findInterceptRule(message, staticRules), null);

  // A held lease only needs the text evidence, so a gateway that reports a
  // different sender cannot let the OTP through.
  const leasedRules = interceptPresetRules('guangdong-sso-auth', env, { leased: true });
  const matched = findInterceptRule(message, leasedRules);
  assert.equal(matched?.name, 'guangdong-sso-auth');
  assert.equal(interceptShouldSilence(matched), true);
  assert.equal(interceptShouldStore(matched), true);
});

test('leased guangdong preset still requires SSO text evidence', async () => {
  const { interceptPresetRules } = await import('../src/pipeline.js');
  const leasedRules = interceptPresetRules('guangdong-sso-auth', {}, { leased: true });
  const unrelated = { text: '【银行】您的验证码为 889900，请勿泄露。\n发件号码: 95588' };
  assert.equal(findInterceptRule(unrelated, leasedRules), null);
  assert.equal(findInterceptRule({ text: '今天天气不错' }, leasedRules), null);
});

test('strips PushPlus detail page chrome so content and cross-ingress fingerprint match', async () => {
  const detailText = htmlToText([
    '<title>短信转发 - pushplus(推送加)</title>',
    '<div>短信转发</div>',
    '<div>example-user</div>',
    '<div>2026-06-06 08:59:59</div>',
    '<p>【政务短信平台】本次短信验证码为123456，有效期5分钟。</p>',
    '<p>发件号码: 10690000</p>',
    '<p>发件时间: 2026/06/06 08:59:57</p>',
    '<p>#SMS</p>',
  ].join('\n'));
  const directText = [
    '【政务短信平台】本次短信验证码为123456，有效期5分钟。',
    '发件号码: 10690000',
    '发件时间: 2026/06/06 08:59:57',
    '#SMS',
  ].join('\n');

  assert.equal(extractSmsContent(detailText), '【政务短信平台】本次短信验证码为123456，有效期5分钟。');

  const originalCrypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
  try {
    const detailIds = await messageSourceIds({ shortCode: 'pp-1', title: '短信转发' }, detailText);
    const directIds = await messageSourceIds({ sourceId: 'direct-1', title: '短信转发' }, directText);
    const detailFp = detailIds.find(id => id.startsWith('sms-fingerprint:'));
    const directFp = directIds.find(id => id.startsWith('sms-fingerprint:'));
    assert.ok(detailFp);
    assert.equal(detailFp, directFp);
  } finally {
    if (originalCrypto) Object.defineProperty(globalThis, 'crypto', originalCrypto);
    else delete globalThis.crypto;
  }
});

test('identical SMS body with different sender or timestamp produces distinct dedupe ids', async () => {
  const originalCrypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
  try {
    const first = await messageSourceIds(
      { title: '短信转发', sender: '10001', sentAt: '2026-12-18 10:00:00', body: '您的验证码是 123456' },
      '您的验证码是 123456\n#SMS',
    );
    const second = await messageSourceIds(
      { title: '短信转发', sender: '10001', sentAt: '2026-12-18 10:05:00', body: '您的验证码是 123456' },
      '您的验证码是 123456\n#SMS',
    );
    assert.equal(first.length, 2);
    assert.equal(second.length, 2);
    assert.equal(first.some(id => second.includes(id)), false);
  } finally {
    if (originalCrypto) Object.defineProperty(globalThis, 'crypto', originalCrypto);
    else delete globalThis.crypto;
  }
});

test('PushPlus webhook adapter without inline content leaves body undefined for enrichment', () => {
  const adapted = adaptPushPlusWebhookPayload({
    shortCode: 'pp-only',
    title: '短信转发',
  });
  assert.equal(adapted.shortCode, 'pp-only');
  assert.equal(adapted.body, undefined);
});

test('messageMatchesRule honors textExcludesAny guardrails', () => {
  const rule = {
    name: 'routine-notice',
    action: 'silence',
    textIncludesAll: ['【广东省12345热线平台】', '受理编号'],
    textExcludesAny: ['验证码', '不予受理'],
  };
  assert.equal(
    messageMatchesRule('【广东省12345热线平台】您好！您的诉求已受理，受理编号（01260000000000000001）。', rule),
    true,
  );
  assert.equal(
    messageMatchesRule('【广东省12345热线平台】受理编号（01260000000000000001），验证码123456。', rule),
    false,
  );
  assert.equal(
    messageMatchesRule('【广东省12345热线平台】受理编号（01260000000000000001），不予受理。', rule),
    false,
  );
});

test('hotline-12345-routine-silent silences routine templates without storing or affecting OTPs', () => {
  assert.equal(WORKFLOW_LEASED_PRESETS.has('hotline-12345-routine-silent'), false);
  const rules = loadInterceptRules({ SMS_INTERCEPT_PRESETS: 'hotline-12345-routine-silent' });
  assert.equal(rules.length, 9);

  const gdAccepted = findInterceptRule(
    '【广东省12345热线平台】您好！您的诉求已受理，受理编号（01260000000000000001），请通过广东省12345热线平台“即接即办”微信小程序，进入“我的-我的诉求”查看办理进度、补充材料或发起催办，感谢您的支持！',
    rules,
  );
  assert.equal(gdAccepted?.name, 'hotline-12345-gd-accepted');
  assert.equal(interceptShouldSilence(gdAccepted), true);
  assert.equal(interceptShouldStore(gdAccepted), false);

  const gzReceived = findInterceptRule(
    '【广州政务】您的事项（编号0126000000000000002）已收到，如属分类处理或需补充将告知。可在微信广州12345个人中心查进度',
    rules,
  );
  assert.equal(gzReceived?.name, 'hotline-12345-gz-received');
  assert.equal(interceptShouldSilence(gzReceived), true);
  assert.equal(interceptShouldStore(gzReceived), false);

  const gdReplied = findInterceptRule(
    '【广东省12345热线平台】举报示例门店用工台账问题（工单编号：01260000000000000003）已有回复。请通过广东省12345热线平台“即接即办”微信小程序，进入“我的-我的诉求”，查询处理结果并于7天内进行评价，感谢您的支持！',
    rules,
  );
  assert.equal(gdReplied?.name, 'hotline-12345-gd-replied');
  assert.equal(interceptShouldSilence(gdReplied), true);
  assert.equal(interceptShouldStore(gdReplied), false);

  const gzCompleted = findInterceptRule(
    '【广州政务】您好，您反映示例饭店夜间占道经营问题（事项编号：01260000000000000004）已由某街道处理完毕，请通过微信“广州12345”-个人中心-我的诉求，查询处理结果并于5天内进行评价，感谢您的理解和支持。',
    rules,
  );
  assert.equal(gzCompleted?.name, 'hotline-12345-gz-completed');
  assert.equal(interceptShouldSilence(gzCompleted), true);
  assert.equal(interceptShouldStore(gzCompleted), false);

  const gzDispatched = findInterceptRule(
    '【广州政务】您好，您向广州12345自助下单反映的事项，我们已根据热线管理办法和实施细则的要求，按职责规定登记工单并转派至相应部门跟进处理。请通过 广州12345 微信-个人中心-我的诉求了解最新进度。感谢您的理解和支持！',
    rules,
  );
  assert.equal(gzDispatched?.name, 'hotline-12345-gz-dispatched');
  assert.equal(interceptShouldSilence(gzDispatched), true);
  assert.equal(interceptShouldStore(gzDispatched), false);

  const gzSplitDispatched = findInterceptRule(
    '【广州政务】您好，您向广州12345反映示例门店环境卫生问题（事项编号：01260000000000000005）已按职能划分，分别转派至相应部门跟进。请通过微信“广州12345”-个人中心-我的诉求，查询分单详情，并于5天内对受理人员服务进行评价。',
    rules,
  );
  assert.equal(gzSplitDispatched?.name, 'hotline-12345-gz-split-dispatched');
  assert.equal(interceptShouldSilence(gzSplitDispatched), true);
  assert.equal(interceptShouldStore(gzSplitDispatched), false);

  const gdExtended = findInterceptRule(
    '【广东省12345热线平台】您好，关于您反映编号01260000000000000006的事项，因“情况复杂需进一步调处”，已于2026-12-24 10:00:00申请延期处理，现延期到。',
    rules,
  );
  assert.equal(gdExtended?.name, 'hotline-12345-gd-extended');
  assert.equal(interceptShouldSilence(gdExtended), true);
  assert.equal(interceptShouldStore(gdExtended), false);

  const gzExtended = findInterceptRule(
    '【广州政务】您好，您向广州12345反映的事项（事项编号：01260000000000000007）因情况复杂已申请延期处理。',
    rules,
  );
  assert.equal(gzExtended?.name, 'hotline-12345-gz-extended');
  assert.equal(interceptShouldSilence(gzExtended), true);
  assert.equal(interceptShouldStore(gzExtended), false);

  const gzDistrictExtended = findInterceptRule(
    '【广州政务】广州市示例区人民政府提醒，工单01260000000000000009因情况复杂需进一步调处，现延期到2026-12-31。',
    rules,
  );
  assert.equal(gzDistrictExtended?.name, 'hotline-12345-gz-extended');
  assert.equal(interceptShouldSilence(gzDistrictExtended), true);
  assert.equal(interceptShouldStore(gzDistrictExtended), false);

  const gzDistrictLongExtended = findInterceptRule(
    '【广州政务】广州市示例区人民政府提醒，工单01260000000000000010因经过深入调查和分析，需要额外的10天时间进行进一步的核查和分析，因此我们需作延期处理。现延期到2027-01-10。',
    rules,
  );
  assert.equal(gzDistrictLongExtended?.name, 'hotline-12345-gz-extended');
  assert.equal(interceptShouldSilence(gzDistrictLongExtended), true);
  assert.equal(interceptShouldStore(gzDistrictLongExtended), false);

  const gzProgress = findInterceptRule(
    '【广州政务】您反映的事项（编号01260000000000000008）已有进度，请通过微信“广州12345”个人中心查询，并在5天内评价',
    rules,
  );
  assert.equal(gzProgress?.name, 'hotline-12345-gz-progress');
  assert.equal(interceptShouldSilence(gzProgress), true);
  assert.equal(interceptShouldStore(gzProgress), false);

  assert.equal(
    findInterceptRule(
      '【广州政务】您反映的事项（编号01260000000000000008）已有进度，需补正材料，请通过微信“广州12345”个人中心查询。',
      rules,
    ),
    null,
  );

  assert.equal(
    findInterceptRule(
      '【广东省12345热线平台】您好，关于您反映编号01260000000000000006的事项，申请延期处理前需补正材料。',
      rules,
    ),
    null,
  );

  assert.equal(
    findInterceptRule(
      '【广州政务】您好，您向广州12345反映示例门店问题（事项编号：01260000000000000005）转派至相应部门跟进前需补正材料。',
      rules,
    ),
    null,
  );

  assert.equal(
    findInterceptRule('【广州政务】您好，您向广州12345自助下单反映的事项，登记工单并转派时需补正材料。', rules),
    null,
  );

  assert.equal(
    findInterceptRule('【广东省12345热线平台】您的登录验证码为123456，请勿泄露。', rules),
    null,
  );
  assert.equal(
    findInterceptRule('【广州政务】您的事项（编号0126000000000000002）已收到，需补正材料，可在微信广州12345个人中心查进度。', rules),
    null,
  );
  assert.equal(
    findInterceptRule(
      '【广州政务】您好，您反映的事项（编号01260000000000000011）缺少必要信息，需补充，请在3天内通过门户网站补充完善后重新提交。',
      rules,
    ),
    null,
  );
  assert.equal(
    findInterceptRule('【广州政务】政务大厅清明节放假安排现延期到下周公布。', rules),
    null,
  );
});
