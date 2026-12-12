// Qoder CLI 接入自测：交互初始指令（-i）、免审批开关、无头参数（-p 走 stdin）、
// 国际版（qoder / qodercli）与国内版（qodercn / qoderclicn）命令名、安装引导与登录态识别。
import assert from 'node:assert';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MODELS, getModel, canRunHeadless, detectModelAuth } from '../src/models.mjs';
import { planCliInvocation } from '../src/planner.mjs';

test('qoder：注册为可开窗、可无头的 CLI，并认国际版/国内版命令名', () => {
  const m = getModel('qoder');
  assert.ok(m, 'MODELS 里要有 qoder');
  assert.equal(m.bin, 'qoder');
  assert.deepEqual(m.altBins, ['qodercli', 'qodercn', 'qoderclicn'],
    '国际版装出 qodercli，国内版装出 qodercn / qoderclicn，都要能认出来');
  assert.equal(typeof m.seedArgs, 'function');
  assert.equal(canRunHeadless('qoder'), true);
});

test('qoder 安装引导：国内版 qoder.cn 脚本，按平台给可执行命令', () => {
  const det = { id: 'qoder', name: 'Qoder CLI（阿里）', bin: 'qoder', available: false, path: '' };
  const a = detectModelAuth('qoder', det);
  assert.equal(a.status, 'not_installed');
  if (process.platform === 'win32') {
    assert.match(a.installCmd, /qoder\.cn\/install\.ps1/);
  } else {
    assert.match(a.installCmd, /qoder\.cn\/install \| bash/);
  }
  assert.match(a.note, /qoder\.com/, '国际版渠道也要给出');
  assert.match(a.note, /QODERCN_PERSONAL_ACCESS_TOKEN/);
  assert.match(a.note, /QODER_PERSONAL_ACCESS_TOKEN/);
});

test('qoder 登录态：识别国内版 ~/.qoder-cn/.auth/user 凭据', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'qoderhome_'));
  const oldUser = process.env.USERPROFILE;
  const oldHome = process.env.HOME;
  try {
    fs.mkdirSync(path.join(home, '.qoder-cn', '.auth'), { recursive: true });
    fs.writeFileSync(path.join(home, '.qoder-cn', '.auth', 'user'), 'x'.repeat(64));
    process.env.USERPROFILE = home;
    process.env.HOME = home;
    delete process.env.QODERCN_PERSONAL_ACCESS_TOKEN;
    delete process.env.QODER_PERSONAL_ACCESS_TOKEN;
    const det = { id: 'qoder', name: 'Qoder CLI（阿里）', bin: 'qodercn', available: true, path: '/x/qodercn' };
    const a = detectModelAuth('qoder', det);
    assert.equal(a.loggedIn, true);
    assert.equal(a.method, 'oauth');
    assert.match(a.detail, /Qoder CN/);
  } finally {
    if (oldUser === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = oldUser;
    if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
    try { fs.rmSync(home, { recursive: true, force: true }); } catch {}
  }
});

test('qoder seedArgs：默认免审批 + -i 带初始指令进交互，可关', () => {
  const m = MODELS.qoder;
  assert.deepEqual(m.seedArgs('写第一批', {}), ['--dangerously-skip-permissions', '-i', '写第一批']);
  assert.deepEqual(m.seedArgs('写第一批', { qoderSkipPermissions: false }), ['-i', '写第一批']);
});

test('qoder 无头：-p + --dangerously-skip-permissions，prompt 走 stdin；npm 壳要过 shell', () => {
  const r = planCliInvocation('qoder', '写第一批', 'C:\\Users\\Alex\\AppData\\Roaming\\npm\\qoder');
  assert.deepEqual(r.args, ['-p', '--dangerously-skip-permissions'],
    '国内版 qodercn 不认 --yolo，两个渠道都认 --dangerously-skip-permissions');
  assert.equal(r.viaStdin, true, 'qoder -p 从 stdin 读 prompt');
  assert.equal(r.useShell, true, 'npm shim 不过 shell 在 Windows 上起不来');
});
