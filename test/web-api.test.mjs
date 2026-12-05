/** 离线用例：设置界面管理 API 的准入校验（回环 / trustedHosts / 同源 / 宿主拒绝）。 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { checkWebAccess, isLoopbackHost, isSameOriginRequest, isTrustedHost } from '../lib/host/web-api.js';

/** 造一个带指定请求头的请求。 */
const req = (headers) => ({ headers });

test('isLoopbackHost：只认 127.0.0.1 / localhost / [::1]', () => {
  for (const host of ['127.0.0.1:57753', 'localhost:3000', '[::1]:8080', 'LOCALHOST']) {
    assert.equal(isLoopbackHost(host), true, host);
  }
  for (const host of ['192.168.1.9:3000', 'evil.com', '', undefined, 'localhost.evil.com']) {
    assert.equal(isLoopbackHost(host), false, String(host));
  }
});

test('isTrustedHost：按宿主声明的 authority 精确匹配（无端口则只比 hostname）', () => {
  assert.equal(isTrustedHost('dsh.lan:8443', ['dsh.lan:8443']), true);
  assert.equal(isTrustedHost('dsh.lan:9443', ['dsh.lan:8443']), false, '端口不同不算命中');
  assert.equal(isTrustedHost('dsh.lan:1234', ['dsh.lan']), true, '无端口声明匹配任意端口');
  assert.equal(isTrustedHost('other.lan:1234', ['dsh.lan']), false);
  assert.equal(isTrustedHost('dsh.lan', []), false, '没有声明时一律不信任');
  assert.equal(isTrustedHost('dsh.lan', 'not-an-array'), false);
});

test('读接口：回环与省略 Host 放行，未声明的外部 Host 拒绝', () => {
  assert.equal(checkWebAccess(req({ host: '127.0.0.1:57753' })), undefined);
  assert.equal(checkWebAccess(req({})), undefined, 'Desktop 代理可能剥掉 Host');
  assert.equal(checkWebAccess(req({ host: '192.168.1.9:3000' })), 403);
  assert.equal(checkWebAccess(req({ host: '192.168.1.9:3000' }), { trustedHosts: ['192.168.1.9'] }), undefined);
});

test('写接口：跨站 Origin / Origin:null / sec-fetch-site 拒绝，同源与无 Origin 放行', () => {
  const write = (headers, opts = {}) => checkWebAccess(req(headers), { checkOrigin: true, ...opts });
  assert.equal(write({ host: '127.0.0.1:1', origin: 'https://evil.com' }), 403);
  assert.equal(write({ host: '127.0.0.1:1', origin: 'null' }), 403);
  assert.equal(write({ host: '127.0.0.1:1', 'sec-fetch-site': 'cross-site' }), 403);
  assert.equal(write({ host: '127.0.0.1:1', origin: 'http://127.0.0.1:1' }), undefined);
  assert.equal(write({ host: '127.0.0.1:1' }), undefined, '无 Origin 表示不是页面发起的');
});

test('宿主 requestRejection 优先：401/403 直接透传', () => {
  assert.equal(checkWebAccess(req({ host: '127.0.0.1:1' }), { requestRejection: () => 401 }), 401);
  assert.equal(checkWebAccess(req({ host: '127.0.0.1:1' }), { requestRejection: () => 403 }), 403);
  assert.equal(checkWebAccess(req({ host: '127.0.0.1:1' }), { requestRejection: () => undefined }), undefined);
});

test('hostFence：宿主已接管 Host 准入时不再按回环/trustedHosts 二次判 Host', () => {
  const lan = () => req({ host: '192.168.1.9:3000' });
  // 宿主放行（dsh web 绑 LAN 网卡：Host 是网卡 IP、trustedHosts 为空）
  assert.equal(checkWebAccess(lan(), { requestRejection: () => undefined, hostFence: () => true }), undefined);
  // 但跨站与 Origin 仍然由插件兜住
  assert.equal(
    checkWebAccess(req({ host: '192.168.1.9:3000', 'sec-fetch-site': 'cross-site' }), { hostFence: () => true }),
    403,
  );
  assert.equal(
    checkWebAccess(req({ host: '192.168.1.9:3000', origin: 'https://evil.com' }), { hostFence: () => true, checkOrigin: true }),
    403,
  );
  // 宿主明确拒绝时按宿主的状态码返回
  assert.equal(checkWebAccess(lan(), { requestRejection: () => 401, hostFence: () => true }), 401);
  // 没有宿主门禁时仍按插件自己的 Host 规则拒绝
  assert.equal(checkWebAccess(lan(), { hostFence: () => false }), 403);
});

test('isSameOriginRequest：等价于写接口门禁', () => {
  assert.equal(isSameOriginRequest(req({ host: '127.0.0.1:1', origin: 'https://evil.com' })), false);
  assert.equal(isSameOriginRequest(req({ host: '127.0.0.1:1', origin: 'http://127.0.0.1:1' })), true);
  assert.equal(isSameOriginRequest(req({ host: '10.0.0.2:1' })), false, '非回环 Host 未声明 trustedHosts');
});
