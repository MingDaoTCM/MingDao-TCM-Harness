// 桌面版编排层测试（纯 Node —— 不需要图形环境）。
//
// 为什么这层要单独测：Electron 必须在有 X server 的机器上才能起来，CI/开发机常常没有。
// 把「起内核 + 起问诊台 + 两边都真能访问」这段逻辑放在 orchestrator.mjs 里，
// 就能在这里**端到端验证**；main.js 只剩开窗口/托盘，属于照抄内核 desktop/ 的成熟写法。
//
// main.js 自身没法在这里运行，但它的**静态完整性**（语法 / 引用的文件存在 / 关键导出名）
// 仍然可以断言 —— 少一个导出、路径写错，在桌面机上就是"双击没反应"。
//
// 运行：node tools/tcm-ui/test/desktop-orchestrator.test.mjs
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  checkForUpdate,
  downloadInstallerFile,
  installFromSiteFlow,
  installHint,
  installLayer,
  pickArtifact,
  pickSha256,
  REQUIRED_LAYER_FILES,
  resolveAppRoot,
  resolveKernelRoot,
  startApp,
  verifyLayerInstalled,
  versionGt,
} from '../desktop/orchestrator.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.resolve(HERE, '..');
const REPO = path.resolve(UI_DIR, '..', '..');
const KERNEL = process.env.MINGDAO_KERNEL || path.resolve(REPO, '..', 'MingDao-Harness');

let passed = 0;
let failed = 0;
async function testAsync(name, fn) {
  try { await fn(); passed += 1; console.log(`  ✓ ${name}`); }
  catch (e) { failed += 1; console.log(`  ✗ ${name}\n      ${e?.message || e}`); }
}

console.log('\n[1] 路径解析');
await testAsync('resolveAppRoot：开发态解析到仓库根（其下有 layer/ 与 tools/tcm-ui）', () => {
  const root = resolveAppRoot({ here: path.join(UI_DIR, 'desktop') });
  assert.equal(root, REPO);
  assert.ok(fs.existsSync(path.join(root, 'layer', 'packs', 'tcm', 'pack.mjs')));
  assert.ok(fs.existsSync(path.join(root, 'tools', 'tcm-ui', 'server.mjs')));
});
await testAsync('resolveAppRoot：打包态解析到 resources/app', () => {
  assert.equal(resolveAppRoot({ packaged: true, resourcesPath: '/x/resources' }), path.join('/x/resources', 'app'));
});
await testAsync('resolveKernelRoot：找到内核（有 src/web/server.js）', () => {
  const root = resolveKernelRoot({ appRoot: REPO, explicit: KERNEL });
  assert.ok(root, '应能解析出内核目录');
  assert.ok(fs.existsSync(path.join(root, 'src', 'web', 'server.js')));
});
await testAsync('resolveKernelRoot：找不到时返回 null（调用方据此给可操作报错）', () => {
  // ⚠ 必须先清掉 MINGDAO_KERNEL：CI 里门禁命令要用它，所以那个环境变量是**设着**的，
  // 而这条断言的语义恰恰是「哪儿都找不到」——不清就等于在测另一个场景。
  // （本机不设该变量，所以它一直在本地是绿的，是 GitHub CI 先把它照出来的。）
  const saved = process.env.MINGDAO_KERNEL;
  delete process.env.MINGDAO_KERNEL;
  try {
    assert.equal(resolveKernelRoot({ explicit: '/nonexistent-kernel-xyz', appRoot: '/nonexistent-app' }), null);
  } finally {
    if (saved !== undefined) process.env.MINGDAO_KERNEL = saved;
  }
});
await testAsync('resolveKernelRoot：显式传入优先于 MINGDAO_KERNEL 环境变量', () => {
  const saved = process.env.MINGDAO_KERNEL;
  process.env.MINGDAO_KERNEL = '/definitely-not-a-kernel';
  try {
    assert.equal(resolveKernelRoot({ explicit: KERNEL }), KERNEL, '显式给的内核必须赢过环境变量');
  } finally {
    if (saved === undefined) delete process.env.MINGDAO_KERNEL; else process.env.MINGDAO_KERNEL = saved;
  }
});

console.log('\n[1b] 垂域层安装自检（R-1：装不上时必须报得让人能修）');

// 这一组用例守的是**错误信息的可操作性**，不是某个字段的值。
// 背景（审计 v0.1.40 §3.1）：垂域层没装上时，内核抛的是「服务商 "dify" 缺少 baseUrl，
// 请运行 mingdao init 重新配置」——而 mingdao init 是重配 API Key 的向导，
// 照做一百遍也不会让 providers/dify.mjs 出现。报错把人指向永远修不好的方向，
// 是这个项目定义的「静默失败」里最坏的一种：报了错，但错在归因。
await testAsync('verifyLayerInstalled：齐全时静默通过（不抛错）', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tcm-vli-ok-'));
  for (const rel of REQUIRED_LAYER_FILES) {
    fs.mkdirSync(path.dirname(path.join(home, rel)), { recursive: true });
    fs.writeFileSync(path.join(home, rel), '// stub\n');
  }
  verifyLayerInstalled({ home, appRoot: REPO, layer: { pack: '已安装', provider: '已安装' } });
});

await testAsync('★ verifyLayerInstalled：缺 provider 时必须抛错，且点明「与 API Key 无关」', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tcm-vli-miss-'));
  // 只造 pack，缺 providers/dify.mjs —— 正是「打包 filter 漏了 layer/providers」的形态
  fs.mkdirSync(path.join(home, 'packs', 'tcm'), { recursive: true });
  fs.writeFileSync(path.join(home, 'packs', 'tcm', 'pack.mjs'), '// stub\n');
  fs.writeFileSync(path.join(home, 'packs', 'tcm', 'pack.json'), '{}\n');

  let msg = '';
  assert.throws(
    () => verifyLayerInstalled({ home, appRoot: REPO, layer: { pack: '已安装', provider: '失败：EPERM' } }),
    (e) => { msg = String(e?.message || ''); return true; },
  );
  // 三条都要：说清缺什么、说清与 Key 无关、说清安装包该有什么
  assert.ok(msg.includes('providers'), '必须点出缺失的是哪一项：' + msg);
  assert.ok(/mingdao init 无法修复/.test(msg), '必须明确否掉「mingdao init」这个错误方向：' + msg);
  assert.ok(msg.includes(path.join(REPO, 'layer')), '必须指出安装包里该有什么，便于核对打包产物：' + msg);
  // 反例守卫：错误信息里不得**只**说 baseUrl（那正是内核原来那句误导的话）
  assert.ok(!/缺少 baseUrl/.test(msg), '不得复述内核那句误导性报错：' + msg);
});

await testAsync('★ verifyLayerInstalled：三个必需文件都来自 REQUIRED_LAYER_FILES（唯一定义处）', () => {
  // 守的是「新增扩展点却忘了加进自检」：CRLF 无关，只比集合。
  const want = [
    path.join('providers', 'dify.mjs'),
    path.join('packs', 'tcm', 'pack.mjs'),
    path.join('packs', 'tcm', 'pack.json'),
  ];
  assert.deepEqual([...REQUIRED_LAYER_FILES], want, '必需文件清单变了？同步修改自检与打包 filter 的断言');
  // 反向断言：清单里的每一项都必须真的存在于仓库的 layer/ 下（否则自检永远红）
  for (const rel of REQUIRED_LAYER_FILES) {
    const src = path.join(REPO, 'layer', rel.replace(/^providers[\\/]/, 'providers' + path.sep).replace(/^packs[\\/]/, 'packs' + path.sep));
    assert.ok(fs.existsSync(src), `仓库里应有 ${rel}（自检会要求在 home 里出现它）`);
  }
});

await testAsync('★ 装好的 provider 必须被内核解析成 dify，而不是 custom: 直连', async () => {
  // 这条守的是**静默绕过 Dify**（审计 v0.1.40 §3.1 的反面教材）：
  // 曾有人（我）提议把 dify 声明进 `config.customModels`。那样 `pc.name` 会变成
  // `custom:dify-chatflow`，含冒号 → `customProviderFile()` 返回 null → **dify.mjs 不加载**，
  // 请求落到 OpenAI 兼容直连：问诊不走知识库、病历不落盘，而且**不报错**。
  //
  // 这里手工构造「installLayer 成功之后」的形态（用写文件代替 cpSync，
  // 绕开本机 copyfile 限制，否则这条用例会被沙箱拦掉而失去意义）。
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tcm-prov-'));
  fs.mkdirSync(path.join(home, 'providers'), { recursive: true });
  fs.writeFileSync(
    path.join(home, 'providers', 'dify.mjs'),
    fs.readFileSync(path.join(REPO, 'layer', 'providers', 'dify.mjs')),
  );
  // pointConfigAtDify 写出来的形态：provider=dify，**没有**顶层 baseUrl
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({
    provider: 'dify', model: 'dify-chatflow', permission: 'ask', sandbox: 'off',
  }, null, 2));

  const saved = process.env.MINGDAO_HOME;
  process.env.MINGDAO_HOME = home;
  try {
    const idx = await import(pathToFileURL(path.join(KERNEL, 'src', 'providers', 'index.js')).href);
    const cfg = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
    const pc = idx.resolveProviderConfig(cfg, cfg.model);

    assert.equal(pc.name, 'dify', 'provider 名必须是 dify；custom:<模型名> 会走直连并静默绕过 Dify 工作流');
    assert.equal(pc.baseUrl, '', '此形态下 baseUrl 就是空的 —— 它是**无害的**，因为模块存在时会先加载');
    const file = idx.customProviderFile(pc.name);
    assert.ok(file && fs.existsSync(file), 'provider 名必须能解析到 providers/dify.mjs');

    const p = await idx.createProvider(cfg, 'dify-chatflow');
    assert.equal(p.name, 'dify', 'createProvider 必须落到 dify');
    assert.equal(typeof p.chat, 'function', '必须是一个可用的 provider');
  } finally {
    if (saved === undefined) delete process.env.MINGDAO_HOME; else process.env.MINGDAO_HOME = saved;
  }
});

console.log('\n[1c] 更新链路纯函数（S-1 教训：取 sha256 必须可执行，不能只靠正则 grep）');

await testAsync('pickSha256：命中返回小写 sha256', () => {
  const files = [{ name: 'a.deb', sha256: 'ABCDEF1234'.repeat(6) + 'ABCD' }];
  assert.equal(pickSha256(files, 'a.deb'), 'abcdef1234abcdef1234abcdef1234abcdef1234abcdef1234abcdef1234abcd');
});

await testAsync('pickSha256：同名精确匹配，不因大小写/前后缀误配', () => {
  const files = [
    { name: 'app-x64.deb', sha256: 'a'.repeat(64) },
    { name: 'app-x64.dmg', sha256: 'b'.repeat(64) },
  ];
  assert.equal(pickSha256(files, 'app-x64.deb'), 'a'.repeat(64));
});

await testAsync('pickSha256：找不到或清单为空返回空串（fail-closed 的前置）', () => {
  assert.equal(pickSha256([{ name: 'x.deb', sha256: 'c'.repeat(64) }], 'y.deb'), '');
  assert.equal(pickSha256(null, 'x.deb'), '');
  assert.equal(pickSha256([], 'x.deb'), '');
  assert.equal(pickSha256([{ name: 'x.deb' }], 'x.deb'), '', '清单缺 sha256 字段时返回空串，调用方应拒绝安装');
});

await testAsync('pickSha256：sha256 大小写归一（清单可能给大写）', () => {
  assert.equal(pickSha256([{ name: 'a.deb', sha256: 'FF'.repeat(32) }], 'a.deb'), 'ff'.repeat(32));
});

console.log('\n[2] 端到端（真起内核 + 真起问诊台）');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'tcm-desktop-test-'));
const d20 = new Date(Date.now() - 20 * 86400000).toISOString();
fs.mkdirSync(path.join(HOME, 'intake', 'P001'), { recursive: true });
fs.writeFileSync(path.join(HOME, 'patients.json'), JSON.stringify({
  nextId: 2, patients: { P001: { id: 'P001', name: '张三', birth: '1990', sex: '男', lastVisitAt: d20, visits: 1 } },
}));
fs.writeFileSync(path.join(HOME, 'intake', 'P001', 'case-1000.json'), JSON.stringify({ patientId: 'P001', collectedAt: d20, zhushu: '失眠', xianbingshi: '三月前入睡困难' }));

/** @type {any} */
let app = null;
await testAsync('startApp：内核与问诊台都起来了，且拿到两个地址', async () => {
  process.env.MINGDAO_HOME = HOME; // 内核从环境变量读 MINGDAO_HOME
  app = await startApp({ appRoot: REPO, kernelRoot: KERNEL, home: HOME, uiPort: 0, quiet: true });
  assert.ok(app.kernelPort > 0, '内核应拿到端口');
  assert.ok(app.uiPort > 0, '问诊台应拿到端口（0 = 让系统分配）');
  assert.match(app.uiUrl, /^http:\/\/127\.0\.0\.1:\d+\/$/);
});
await testAsync('问诊台自带端点可用：/api/tcm/patients + /api/tcm/reminders', async () => {
  const r1 = await fetch(app.uiUrl + 'api/tcm/patients');
  assert.equal(r1.status, 200);
  const j1 = await r1.json();
  assert.equal(j1.patients[0].id, 'P001');
  assert.equal(j1.patients[0].status, 'overdue', '20 天未复诊应判超期');
  const r2 = await fetch(app.uiUrl + 'api/tcm/reminders');
  assert.equal(r2.status, 200);
  assert.equal((await r2.json()).counts.overdue, 1);
});
await testAsync('★ 转发链路可用：/api/state 经代理打到内核（token 在进程内带上）', async () => {
  const r = await fetch(app.uiUrl + 'api/state');
  assert.equal(r.status, 200, '代理应把 /api/* 转发给内核');
  const j = await r.json();
  assert.equal(j.ok, true, '内核返回的 state 应是 ok:true');
});
// ★ 2026-09-24 用户报「似乎没有调用 Dify 工作流」。根因：内核只从 $MINGDAO_HOME/{packs,providers}
//   加载扩展，而打包产物把它们放在 resources/app/layer/... —— 此前**没有任何一步做安装**，
//   干净机器上打开桌面版得到的是裸内核：没有 tcm 工具、没有 dify provider、provider 还是 deepseek。
//   这条断言把「首启必须把垂域层装进 home，并把 provider 指向 Dify」钉住。
await testAsync('★ 全新 home：必须装上 Pack/Provider，并让内核真的挂载 tcm、问诊走 Dify', async () => {
  const fresh = fs.mkdtempSync(path.join(os.tmpdir(), 'tcm-fresh-home-'));
  /** @type {any} */
  let app2 = null;
  const captured = [];
  const origLog = console.log;
  const origWarn = console.warn;
  const origErr = console.error;
  // 内核把"已加载垂域 Pack"打在 **console.error** 上（src/web/server.js），横幅打在 stdout —— 三个都截
  console.log = (...a) => { captured.push(a.map(String).join(' ')); };
  console.warn = (...a) => { captured.push(a.map(String).join(' ')); };
  console.error = (...a) => { captured.push(a.map(String).join(' ')); };
  try {
    app2 = await startApp({ appRoot: REPO, kernelRoot: KERNEL, home: fresh, uiPort: 0, quiet: true });
  } finally { console.log = origLog; console.warn = origWarn; console.error = origErr; }
  try {
    assert.ok(fs.existsSync(path.join(fresh, 'packs', 'tcm', 'pack.mjs')), '必须把打包的 tcm Pack 装进 home');
    assert.ok(fs.existsSync(path.join(fresh, 'providers', 'dify.mjs')), '必须把 dify provider 装进 home');
    assert.equal(app2.layer.pack, '已安装');
    assert.equal(app2.layer.provider, '已安装');
    const cfg = JSON.parse(fs.readFileSync(path.join(fresh, 'config.json'), 'utf8'));
    assert.equal(cfg.provider, 'dify', '问诊必须走 Dify 工作流（路线 A），不能停在 deepseek 直连');
    assert.equal(cfg.model, 'dify-chatflow');
    assert.ok(!('baseUrl' in cfg), '顶层 baseUrl 会压过 Dify 端点（provider 源码明说不要写）——必须删掉');
    // 只验"文件在盘上"不够：要内核**真的挂载**了它
    assert.ok(captured.some((l) => /已加载垂域 Pack.*\btcm\b/.test(l)),
      '内核应挂载 tcm Pack；实际日志：' + captured.join(' | ').slice(0, 300));
  } finally {
    if (app2) await app2.close();
    fs.rmSync(fresh, { recursive: true, force: true });
  }
});

// ★ 这条对应**用户实测报回来的缺陷**（2026-09-23 装上桌面版就看到「未配置数据目录」）：
//   桌面版里 MINGDAO_HOME **是空的**（命令行下启动脚本会设它，所以本机与原来的单测都没暴露），
//   于是「内核用 ~/.mingdao、界面拿到空串」。修法是向内核要它解析的结果；这条把那个组合钉住。
await testAsync('★ MINGDAO_HOME 为空时，也必须把内核解析出的数据目录交给界面', async () => {
  const savedHome = process.env.HOME;
  const savedMh = process.env.MINGDAO_HOME;
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tcm-fake-home-'));
  process.env.HOME = fakeHome;      // mingdaoHome() 走 os.homedir()，POSIX 上就是 $HOME
  delete process.env.MINGDAO_HOME;  // ← 桌面版的真实情况：这个变量根本没设
  /** @type {any} */
  let app2 = null;
  try {
    app2 = await startApp({ appRoot: REPO, kernelRoot: KERNEL, uiPort: 0, quiet: true });
    assert.equal(app2.home, path.join(fakeHome, '.mingdao'), '界面拿到的主目录必须与内核解析的一致');
    const r = await fetch(app2.uiUrl + 'api/tcm/reminders');
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.ok, true, '不能是「未配置数据目录」：' + JSON.stringify(j));
    assert.ok(j.counts, '应返回提醒计数（哪怕是 0）');
  } finally {
    if (app2) await app2.close();
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    if (savedMh !== undefined) process.env.MINGDAO_HOME = savedMh;
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});
await testAsync('界面静态资源可用（打开的就是这个前端）', async () => {
  const r = await fetch(app.uiUrl);
  assert.equal(r.status, 200);
  const html = await r.text();
  assert.match(html, /明道中医/);
  assert.match(html, /\/js\/app\.js/);
});
await testAsync('close()：能干净关掉（不留住进程）', async () => {
  await app.close();
  await assert.rejects(fetch(app.uiUrl + 'api/tcm/reminders'), '关闭后不应再能访问');
});

console.log('\n[3] Electron 壳的静态完整性（这里跑不了 Electron，但能挡住"双击没反应"类错误）');
const DESKTOP = path.join(UI_DIR, 'desktop');
await testAsync('main.js / orchestrator.mjs / package.json / electron-builder.yml 都在', () => {
  for (const f of ['main.js', 'orchestrator.mjs', 'package.json', 'electron-builder.yml']) {
    assert.ok(fs.existsSync(path.join(DESKTOP, f)), `缺文件：desktop/${f}`);
  }
});
await testAsync('package.json：main 指向 main.js，且声明了 electron 依赖与 type=module', () => {
  const p = JSON.parse(fs.readFileSync(path.join(DESKTOP, 'package.json'), 'utf8'));
  assert.equal(p.main, 'main.js');
  assert.equal(p.type, 'module', 'Electron 28+ 的主进程 ESM 需要 type=module');
  assert.ok(p.devDependencies?.electron, '应声明 electron 依赖');
  assert.ok(p.scripts?.start, '应能用 npm start 起');
});
await testAsync('main.js：只从 orchestrator 取逻辑，且引用的导出都真的存在', () => {
  const src = fs.readFileSync(path.join(DESKTOP, 'main.js'), 'utf8');
  const orch = fs.readFileSync(path.join(DESKTOP, 'orchestrator.mjs'), 'utf8');
  for (const m of src.matchAll(/import\s*\{([^}]+)\}\s*from\s*'\.\/orchestrator\.mjs'/g)) {
    for (const name of m[1].split(',').map((s) => s.trim()).filter(Boolean)) {
      assert.ok(new RegExp('export\\s+(?:async\\s+)?(?:function|const)\\s+' + name + '(?=[^\\w$])').test(orch),
        `main.js 引入了 orchestrator 的 ${name}，但后者未导出`);
    }
  }
});
await testAsync('★ main.js 不做「起服务」的活（那是 orchestrator 的职责，也才测得到）', () => {
  const src = fs.readFileSync(path.join(DESKTOP, 'main.js'), 'utf8');
  assert.ok(!/runWebServer\s*\(/.test(src), 'main.js 不该自己起内核 —— 那样就没法在无图形环境验证了');
  assert.ok(!/startUiServer\s*\(/.test(src), 'main.js 不该自己起代理');
  assert.ok(!/http\.createServer/.test(src), 'main.js 不该自己建 http 服务');
});
await testAsync('electron-builder.yml：内核与问诊台都被 extraResources 带上', () => {
  const y = fs.readFileSync(path.join(DESKTOP, 'electron-builder.yml'), 'utf8');
  assert.ok(/extraResources:/.test(y), '需要 extraResources 才能把内核/前端带进安装包');
  assert.ok(/to:\s*app\b/.test(y), '问诊台与 layer 要落到 resources/app（保持相对布局）');
  assert.ok(/to:\s*kernel\b/.test(y), '内核要落到 resources/kernel');
  assert.ok(/npmmirror|mirror/.test(y), '国内下载 electron 需要镜像（照抄内核 desktop 的做法）');
});

// ── 桌面版「帮助 → 检查更新」的逻辑（放在纯 Node 层就是为了能在这里测）──
await testAsync('★ 版本比较：必须按数字比，不能按字符串比', () => {
  assert.equal(versionGt('0.1.5', '0.1.4'), true);
  assert.equal(versionGt('0.2.0', '0.1.9'), true);
  assert.equal(versionGt('1.0.0', '0.9.9'), true);
  assert.equal(versionGt('0.1.4', '0.1.4'), false);
  assert.equal(versionGt('0.1.3', '0.1.4'), false);
  assert.equal(versionGt('v0.1.5', '0.1.4'), true, '带 v 前缀也要认');
  // 字符串比较会得出 "0.1.10" < "0.1.9" —— 这正是要数字比的原因
  assert.equal(versionGt('0.1.10', '0.1.9'), true);
  assert.equal(versionGt('', '0.1.4'), false);
});
await testAsync('★ 检查更新：四种结果都有明确答案，且**永不抛错**（点了没反应比查不到更糟）', async () => {
  const ok = (body) => async () => ({ ok: true, status: 200, json: async () => body });
  assert.equal((await checkForUpdate({ siteUrl: 'https://s', current: '0.1.4', fetchImpl: ok({ version: '0.1.5' }) })).status, 'newer');
  assert.equal((await checkForUpdate({ siteUrl: 'https://s', current: '0.1.4', fetchImpl: ok({ version: '0.1.4' }) })).status, 'current');
  assert.equal((await checkForUpdate({ siteUrl: 'https://s', current: '0.1.4', fetchImpl: ok({ version: '0.1.3' }) })).status, 'current', '站点比本机旧也算已最新');
  const http = await checkForUpdate({ siteUrl: 'https://s', current: '0.1.4', fetchImpl: async () => ({ ok: false, status: 500, json: async () => ({}) }) });
  assert.equal(http.status, 'unknown');
  assert.match(http.reason, /500/, 'HTTP 失败也要有可读原因');
  const to = await checkForUpdate({ siteUrl: 'https://s', current: '0.1.4', fetchImpl: async () => { throw Object.assign(new Error('x'), { name: 'AbortError' }); } });
  assert.equal(to.status, 'unknown');
  assert.equal(to.reason, '请求超时');
  const empty = await checkForUpdate({ siteUrl: 'https://s', current: '0.1.4', fetchImpl: ok({}) });
  assert.equal(empty.status, 'unknown');
  assert.match(empty.reason, /还没有已发布/);
  assert.equal((await checkForUpdate({ siteUrl: '', current: '0.1.4' })).status, 'unknown');
});

// ★ 2026-09-24：打包 filter 里漏了 `layer/providers/**`，产物只有 Pack 没有 Dify Provider
//   → 桌面版起不来（或补个 baseUrl 就变成"问诊绕过 Dify"）。本机是开发态、直接读仓库，
//   所以这个缺陷**本机跑不出来**。这条测试按 electron-builder 的 filter 组装一个模拟的
//   resources/app，再让 installLayer 去装 —— filter 少一行就会红。
await testAsync('★ 打包布局：按 electron-builder 的 filter 组装产物，垂域层必须装得进去', async () => {
  const yml = fs.readFileSync(path.join(DESKTOP, 'electron-builder.yml'), 'utf8');
  // 解析要**容忍注释与否定模式**（filter 块里现在有说明注释，还会用 '!xxx' 排除子目录）
  const lines = yml.split('\n');
  const start = lines.findIndex((l) => /to:\s*app\s*$/.test(l));
  assert.ok(start >= 0, '应能从 electron-builder.yml 找到 `to: app`');
  const pats = [];
  for (let k = start + 1; k < lines.length; k++) {
    if (/^\s*-\s*from:/.test(lines[k])) break;                 // 下一条 extraResources
    const m = /^\s*-\s*'?([^'\s#]+)'?\s*(?:#.*)?$/.exec(lines[k]);
    if (m && m[1] !== 'filter:') pats.push(m[1]);
  }
  assert.ok(pats.length > 0, '应能解析出 filter 列表，实际：' + JSON.stringify(pats));
  assert.ok(pats.some((p) => p.startsWith('layer/providers/')), 'filter 必须带上 layer/providers/**');
  assert.ok(pats.some((p) => p.startsWith('layer/packs/')), 'filter 必须带上 layer/packs/tcm/**');

  // ★ macOS 访问摄像头必须在 Info.plist 里声明用途说明，否则系统直接拒（与 Electron 权限处理器无关）。
  //   缺了它，mac 上「拍舌象」必然失败 —— 这类「配置缺一项」本机 dev 跑不出来，只有装机才暴露。
  const macCfg = /\nmac:\n([\s\S]*?)(\n[a-z][a-zA-Z]*:|$)/.exec(yml);
  assert.ok(macCfg && /NSCameraUsageDescription/.test(macCfg[1]),
    'mac 段必须声明 NSCameraUsageDescription（否则 mac 摄像头必被系统拒绝）');

  // ★ 必须排除**打包输出目录**与依赖目录：`dist/` 在 desktop/ 下，不排除会被 extraResources
  //   递归复制进自己的产物（dist → resources/app/.../desktop/dist → …），ENAMETOOLONG 打包失败。
  //   （v0.1.16 四条构建腿全红就是这个；本机全新检出没有 dist/，所以只有 CI 才炸得出。）
  assert.ok(pats.includes('!tools/tcm-ui/desktop/dist/**'), 'filter 必须排除 desktop/dist/**（否则打包自我递归）');
  assert.ok(pats.some((x) => x.includes('desktop/node_modules')), 'filter 必须排除 desktop/node_modules/**');

  const pkg = fs.mkdtempSync(path.join(os.tmpdir(), 'tcm-pkg-'));
  const appDir = path.join(pkg, 'app');
  fs.mkdirSync(appDir, { recursive: true });
  for (const raw of pats) {
    if (raw.startsWith('!')) continue;          // 否定模式不参与"要带哪些"（下一段单独应用）
    const rel = raw.replace(/\/\*\*$/, '');
    const src = path.join(REPO, rel);
    if (!fs.existsSync(src)) continue;
    const dst = path.join(appDir, rel);
    if (fs.statSync(src).isDirectory()) fs.cpSync(src, dst, { recursive: true });
    else { fs.mkdirSync(path.dirname(dst), { recursive: true }); fs.copyFileSync(src, dst); }
  }
  // ⚠ 否定模式必须**真的应用**。只 continue 跳过，等于「排除」这件事根本没被测：
  //   实测把 `!tools/tcm-ui/desktop/**`（整目录排除）改回去，测试照样全绿（假绿）。
  //   那正是「断言看着在守、其实什么都没守」，比不写断言更危险。
  for (const raw of pats.filter((x) => x.startsWith('!'))) {
    const rel = raw.slice(1).replace(/\/\*\*$/, '');
    const abs = path.join(appDir, rel);
    if (fs.existsSync(abs)) fs.rmSync(abs, { recursive: true, force: true });
  }
  const pkgHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tcm-pkg-home-'));
  try {
    const layer = installLayer({ home: pkgHome, appRoot: appDir });
    assert.equal(layer.provider, '已安装', '按打包 filter 组装的产物里必须有 dify provider：' + JSON.stringify(layer));
    assert.equal(layer.pack, '已安装', 'Pack 也要能装进去：' + JSON.stringify(layer));
    assert.ok(fs.existsSync(path.join(pkgHome, 'providers', 'dify.mjs')));

    // ★ 通用守卫：server.mjs 里 import 的**每一个**本地模块都必须落在产物里。
    //   逐个文件列举的 filter 漏一个就是"装完起不来"（2026-09-24 连着栽两次：
    //   先漏 layer/providers/**，后漏 tools/tcm-ui/settings.mjs —— 后者是 CI 冒烟
    //   报 Cannot find module 才发现的）。这条断言把整类问题一次挡住。
    const srv = fs.readFileSync(path.join(appDir, 'tools', 'tcm-ui', 'server.mjs'), 'utf8');
    // ⚠ 必须同时扫**动态** import：`await import('./desktop/orchestrator.mjs')` 在
    //   「检查更新」被点击前根本不会执行 —— 静态路径检查与普通断言都覆盖不到。
    //   v0.1.15 就是这样漏出去的（打包 filter 整目录排除 desktop/**，装完点检查更新才报错）。
      const rels = [
        ...[...srv.matchAll(/from\s+'(\.[^']+)'/g)].map((m) => m[1]),
        // 动态 import 也要扫：`await import('./desktop/orchestrator.mjs')` 在点「检查更新」
        // 之前根本不执行，只扫静态 from 会漏掉整类问题（v0.1.15 实测）。
        ...[...srv.matchAll(/import\(\s*'(\.[^']+)'\s*\)/g)].map((m) => m[1]),
      ];
    assert.ok(rels.length > 0, '应能从 server.mjs 解析出本地 import（含动态）');
      assert.ok(rels.some((r) => r.includes('desktop/orchestrator')), '动态 import 必须被扫到');
    const missing = rels
      .map((r) => path.resolve(path.join(appDir, 'tools', 'tcm-ui'), r))
      .filter((abs) => !fs.existsSync(abs))
      .map((abs) => path.relative(appDir, abs));
    assert.deepEqual(missing, [], '产物里缺少被 import 的模块（打包 filter 漏了？）：' + missing.join(', '));
    assert.ok(fs.existsSync(path.join(pkgHome, 'packs', 'tcm', 'pack.mjs')));
  } finally {
    fs.rmSync(pkg, { recursive: true, force: true });
    fs.rmSync(pkgHome, { recursive: true, force: true });
  }
});

// ★ 2026-09-24 CI 冒烟实测：产物里内核版本是 **0.0.0**（只带了 src/、没带 package.json）
//   → 垂域 Pack 的 engines 窗口校验失败 → **Pack 被静默跳过** → 没有 tcm 工具、问诊不走 Dify。
//   这条按 electron-builder 的条目**真的拼一个 kernel/ 出来**，再问内核自己"你是几版" ——
//   比断言 yml 里有某个字符串强得多。
await testAsync('★ 打包后的内核必须报得出真实版本（否则 Pack 被 engines 校验跳过）', async () => {
  const yml = fs.readFileSync(path.join(DESKTOP, 'electron-builder.yml'), 'utf8');
  assert.match(yml, /to:\s*kernel\/package\.json/, 'extraResources 必须把内核 package.json 带进 kernel/');
  const pkgRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tcm-kernel-pkg-'));
  const kdir = path.join(pkgRoot, 'kernel');
  fs.cpSync(path.join(KERNEL, 'src'), path.join(kdir, 'src'), { recursive: true });
  fs.copyFileSync(path.join(KERNEL, 'package.json'), path.join(kdir, 'package.json'));
  try {
    const mod = await import(pathToFileURL(path.join(kdir, 'src', 'packs.js')).href);
    const v = mod.coreVersionOf();
    assert.notEqual(v, '0.0.0', '打包后的内核必须读到真实版本；0.0.0 会让垂域 Pack 被跳过');
    assert.match(v, /^\d+\.\d+\.\d+/, '版本号应形如 x.y.z：' + v);
  } finally { fs.rmSync(pkgRoot, { recursive: true, force: true }); }
});

fs.rmSync(HOME, { recursive: true, force: true });

// ★ 用户报的：发现新版本还要手动去站点下载。回退路径要自己会挑包 ——
//   挑错包比不挑更糟（让人装上一个跑不起来的架构）。
const FILES = [
  { name: 'mingdao-tcm-0.1.13-amd64.deb' },
  { name: 'mingdao-tcm-0.1.13-arm64.dmg' },
  { name: 'mingdao-tcm-0.1.13-x64.dmg' },
  { name: 'mingdao-tcm-0.1.13-x86_64.AppImage' },
  { name: 'mingdao-tcm-setup-0.1.13-x64.exe' },
];
await testAsync('★ pickArtifact：各平台/架构都挑到对的那个包', async () => {
  assert.equal(pickArtifact(FILES, 'darwin', 'arm64'), 'mingdao-tcm-0.1.13-arm64.dmg');
  assert.equal(pickArtifact(FILES, 'darwin', 'x64'), 'mingdao-tcm-0.1.13-x64.dmg');
  assert.equal(pickArtifact(FILES, 'win32', 'x64'), 'mingdao-tcm-setup-0.1.13-x64.exe');
  // Linux：默认给 deb（多数人是 dpkg 装的）；以 AppImage 方式运行时才优先 AppImage
  assert.equal(pickArtifact(FILES, 'linux', 'x64'), 'mingdao-tcm-0.1.13-amd64.deb');
  assert.equal(pickArtifact(FILES, 'linux', 'x64', { appImage: true }), 'mingdao-tcm-0.1.13-x86_64.AppImage');
  // 挑不出来必须返回空串（调用方据此老实说明），**不许瞎猜一个**
  assert.equal(pickArtifact([{ name: 'readme.txt' }], 'darwin', 'arm64'), '');
  assert.equal(pickArtifact([], 'win32', 'x64'), '');
  assert.equal(pickArtifact(FILES, 'freebsd', 'x64'), '');
});


await testAsync('★ 更新端点的模块路径必须能解析（写错 ../desktop 只在运行时炸，测试抓不到）', async () => {
  const srv = fs.readFileSync(path.join(UI_DIR, 'server.mjs'), 'utf8');
  // 从 tools/tcm-ui/server.mjs 出发，desktop/ 是**兄弟目录** → 必须 ./desktop/...
  assert.ok(!/['"]\.\.\/desktop\/orchestrator\.mjs['"]/.test(srv),
    '不得用 ../desktop/orchestrator.mjs（那是 tools/desktop，不存在）');
  assert.match(srv, /['"]\.\/desktop\/orchestrator\.mjs['"]/, '应当用 ./desktop/orchestrator.mjs');
  // 而且要**真的能 import**（解析不到会抛 ERR_MODULE_NOT_FOUND）
  await import(path.join(UI_DIR, 'desktop', 'orchestrator.mjs'));
});

await testAsync('★ 前端不得把 SITE_URL（函数）当字符串插进文案，也不该再出现"内部站点"', async () => {
  const js = fs.readFileSync(path.join(UI_DIR, 'public', 'js', 'settings.js'), 'utf8');
  assert.ok(!/\$\{SITE_URL\}/.test(js), 'SITE_URL 是函数，必须写成 ${SITE_URL()}（否则界面会显示函数源码）');
  assert.ok(!/（内部）|\(内部\)/.test(js), '站点已公开，文案里不该再出现"内部"');
  const srv = fs.readFileSync(path.join(UI_DIR, 'server.mjs'), 'utf8');
  assert.ok(!/内部站点/.test(srv), '站点已公开，注释与文案都该同步');
});


await testAsync('★ 更新下载流程可执行：main.js 委托 installFromSiteFlow，流程里选包 + 取 sha256 + 进度', async () => {
  const raw = fs.readFileSync(path.join(UI_DIR, 'desktop', 'main.js'), 'utf8');
  const main = raw.replace(/^\s*\/\/.*$/gm, '');
  const orch = fs.readFileSync(path.join(UI_DIR, 'desktop', 'orchestrator.mjs'), 'utf8');
  // 流程已从 Electron 壳抽到纯 Node 的 orchestrator（真能执行，见后面的本地 HTTPS 冒烟）
  assert.ok(/return installFromSiteFlow\(\{/.test(main), '安装包下载必须委托给 installFromSiteFlow（不能只定义辅助函数）');
  assert.ok(/pickArtifact\(/.test(orch.replace(/export function pickArtifact\(/, '')), '流程里必须调用 pickArtifact');
  assert.ok(/pickSha256\(/.test(orch.replace(/export function pickSha256\(/, '')), '流程里必须调用 pickSha256');
  assert.ok(/setProgressBar/.test(main) && /onProgress/.test(orch), '下载应给任务栏进度');
  assert.ok(!/前往下载/.test(main), '不得再出现"前往下载"（那是手动下载的老路径）');
  assert.ok(/立即下载并安装/.test(main), '应提供"立即下载并安装"');
});


await testAsync('★ Linux/deb 不能是更新死路：update-available 必须走站点下载', async () => {
  const main = fs.readFileSync(path.join(UI_DIR, 'desktop', 'main.js'), 'utf8');
  const code = main.replace(/^\s*\/\/.*$/gm, '');          // 剥注释再判
  // electron-updater 在 deb 形态下 autoDownload=false（AppImage 差分下载强依赖 APPIMAGE 变量），
  // 若只打日志就什么都不发生 —— 用户实测"Windows/macOS 能自动更新，Linux 不能"正是如此。
  assert.ok(/const linuxDeb = process\.platform === 'linux' && !process\.env\.APPIMAGE/.test(code), '必须识别 deb 形态');
  assert.ok(/updater\.autoDownload = !linuxDeb/.test(code), 'deb 下应关闭 autoDownload（否则抛 ERR_UPDATER_OLD_FILE_NOT_FOUND）');
  assert.ok(/if \(linuxDeb\) \{[\s\S]{0,400}installFromSite\(/.test(code), 'deb 发现新版后必须走站点下载，不能只打日志');
  // 站点兜底只有一处实现，手动路径复用它
  assert.equal((code.match(/async function installFromSite\(/g) || []).length, 1, 'installFromSite 只应有一处定义');
  assert.ok(/return installFromSite\(r\.latest, cur\)/.test(code), '手动「检查更新」也应复用同一实现');
});


await testAsync('★ installFromSiteFlow：mj 必须是函数级变量（v0.1.42 真机 update 崩溃回归）', async () => {
  // 真实事故：C-3 接线时把 `mj` 写在第一个 try 块里（const），第二个 try 块引用它 →
  // 用户点更新 → 弹「下载失败，原因：mj is not defined」✗。
  // 流程已抽到 orchestrator（可执行），这里保留静态钉住 + 后面有真实执行测试。
  const src = fs.readFileSync(path.join(UI_DIR, 'desktop', 'orchestrator.mjs'), 'utf8');
  const m = src.indexOf('export async function installFromSiteFlow(');
  assert.ok(m > 0, 'installFromSiteFlow 未找到');
  const body = src.slice(m, m + 8000);
  const decl = body.indexOf('let mj = null');
  const firstUse = body.search(/mj\?\.files/);
  assert.ok(decl > 0, 'installFromSiteFlow 内必须有 `let mj = null`（函数级声明）');
  assert.ok(firstUse > decl, '`mj` 的声明必须在使用之前');
  assert.ok(!/const\s+mj\s*=/.test(body), '不能用 const 声明 mj（块级作用域 → 第二个 try 拿不到）');
});


// ── 更新流程真实冒烟：本地 HTTPS 服务器（自签测试证书，仅测试用）──
// 为什么要有：2026-11 用户真机点更新，报「下载失败，原因：mj is not defined」✗ ——
// 当时所有测试都是静态 grep，没有一条真正**执行**过这条流程。
const FIXTURES = path.join(HERE, 'fixtures');
const TEST_KEY = fs.readFileSync(path.join(FIXTURES, 'test-key.pem'));
const TEST_CERT = fs.readFileSync(path.join(FIXTURES, 'test-cert.pem'));

const httpsGetInsecure = (u, opts, cb) => https.get(u, { ...opts, rejectUnauthorized: false }, cb);
const fetchJsonInsecure = (u) => new Promise((resolve, reject) => {
  https.get(u, { rejectUnauthorized: false }, (res) => {
    let body = '';
    res.setEncoding('utf8');
    res.on('data', (c) => { body += c; });
    res.on('end', () => {
      let parsed = null;
      try { parsed = JSON.parse(body); } catch { /* 留给调用方 catch */ }
      resolve({
        ok: res.statusCode >= 200 && res.statusCode < 300,
        status: res.statusCode,
        json: async () => { if (parsed === null) throw new Error('HTTP ' + res.statusCode); return parsed; },
      });
    });
  }).on('error', reject);
});

async function withHttpsServer(handler, fn) {
  const server = https.createServer({ key: TEST_KEY, cert: TEST_CERT }, handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const siteUrl = `https://127.0.0.1:${server.address().port}`;
  try { return await fn(siteUrl); }
  finally { await new Promise((r) => server.close(r)); }
}

function makeUpdateDeps(respond = () => ({})) {
  const boxes = []; const opened = []; const progress = []; const openPaths = [];
  return {
    boxes, opened, progress, openPaths,
    showBox: async (opts) => { boxes.push(opts); return respond(opts) || {}; },
    openExternal: (u) => opened.push(u),
    shell: { openPath: async (p) => { openPaths.push(p); return ''; } },
    setProgressBar: (p) => progress.push(p),
  };
}

await testAsync('★ installFromSiteFlow：真实 HTTPS 下载 + 302 重定向 + sha256 通过 → 打开安装包', async () => {
  const payload = Buffer.from('fake-installer-' + 'x'.repeat(2048));
  const sha = crypto.createHash('sha256').update(payload).digest('hex');
  const fileName = 'mingdao-tcm-0.1.99-x64.dmg';
  await withHttpsServer((req, res) => {
    if (req.url === '/api/downloads') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ version: '0.1.99', files: [{ name: fileName, sha256: sha }] }));
    } else if (req.url === `/downloads/${fileName}`) {
      res.writeHead(302, { location: `/cdn/${fileName}` }); res.end();
    } else if (req.url === `/cdn/${fileName}`) {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': payload.length });
      res.end(payload);
    } else { res.writeHead(404); res.end(); }
  }, async (siteUrl) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tcm-upd-'));
    const d = makeUpdateDeps();
    try {
      const r = await installFromSiteFlow({
        siteUrl, latest: '0.1.99', cur: '0.1.0', platform: 'darwin', arch: 'x64',
        downloadsDir: dir, fetchImpl: fetchJsonInsecure, httpsGet: httpsGetInsecure,
        showBox: d.showBox, openExternal: d.openExternal, shell: d.shell, setProgressBar: d.setProgressBar,
      });
      assert.equal(r.ok, true, '流程应成功：' + JSON.stringify(r));
      const out = path.join(dir, fileName);
      assert.ok(fs.existsSync(out), '安装包应落盘');
      assert.equal(crypto.createHash('sha256').update(fs.readFileSync(out)).digest('hex'), sha, '落盘内容应与清单一致');
      assert.ok(d.boxes.some((b) => b.title === '更新已下载'), '应弹「更新已下载」');
      assert.deepEqual(d.openPaths, [out], '应打开下载的安装包');
      assert.equal(d.progress[0], 0.01, '开始下载时应起任务栏进度');
      assert.equal(d.progress[d.progress.length - 1], -1, '结束后应清掉进度');
      assert.deepEqual(d.opened, [], '成功路径不应打开下载页');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

await testAsync('★ installFromSiteFlow：sha256 不匹配 → 删除文件、弹「下载失败」、绝不打开安装包', async () => {
  const payload = Buffer.from('tampered');
  const fileName = 'mingdao-tcm-0.1.99-x64.dmg';
  await withHttpsServer((req, res) => {
    if (req.url === '/api/downloads') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ version: '0.1.99', files: [{ name: fileName, sha256: 'f'.repeat(64) }] }));
    } else if (req.url === `/downloads/${fileName}`) {
      res.writeHead(200, { 'content-length': payload.length }); res.end(payload);
    } else { res.writeHead(404); res.end(); }
  }, async (siteUrl) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tcm-upd-'));
    const d = makeUpdateDeps();
    try {
      const r = await installFromSiteFlow({
        siteUrl, latest: '0.1.99', cur: '0.1.0', platform: 'darwin', arch: 'x64',
        downloadsDir: dir, fetchImpl: fetchJsonInsecure, httpsGet: httpsGetInsecure,
        showBox: d.showBox, openExternal: d.openExternal, shell: d.shell, setProgressBar: d.setProgressBar,
      });
      assert.equal(r.ok, false, 'sha 不匹配必须失败');
      assert.match(String(r.error || ''), /校验失败/, '错误应说明校验失败');
      assert.ok(!fs.existsSync(path.join(dir, fileName)), '校验失败的文件必须删除');
      const warn = d.boxes.find((b) => b.message === '下载失败');
      assert.ok(warn && /校验失败/.test(String(warn.detail)), '应弹「下载失败」并说明原因');
      assert.deepEqual(d.openPaths, [], '校验失败绝不能打开安装包');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

await testAsync('★ installFromSiteFlow：清单缺 sha256 → fail-closed（删除文件、拒绝安装）', async () => {
  const fileName = 'mingdao-tcm-0.1.99-x64.dmg';
  await withHttpsServer((req, res) => {
    if (req.url === '/api/downloads') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ version: '0.1.99', files: [{ name: fileName }] }));
    } else if (req.url === `/downloads/${fileName}`) {
      res.writeHead(200); res.end('no-hash-payload');
    } else { res.writeHead(404); res.end(); }
  }, async (siteUrl) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tcm-upd-'));
    const d = makeUpdateDeps();
    try {
      const r = await installFromSiteFlow({
        siteUrl, latest: '0.1.99', cur: '0.1.0', platform: 'darwin', arch: 'x64',
        downloadsDir: dir, fetchImpl: fetchJsonInsecure, httpsGet: httpsGetInsecure,
        showBox: d.showBox, openExternal: d.openExternal, shell: d.shell, setProgressBar: d.setProgressBar,
      });
      assert.equal(r.ok, false);
      assert.match(String(r.error || ''), /未提供 sha256/);
      assert.ok(!fs.existsSync(path.join(dir, fileName)), '没有 sha256 的包必须删除');
      assert.deepEqual(d.openPaths, [], '不能打开无校验的包');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

await testAsync('★ installFromSiteFlow：没有适配本机的包 → 给出提示，选「打开下载页」则打开站点', async () => {
  await withHttpsServer((req, res) => {
    if (req.url === '/api/downloads') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ version: '0.1.99', files: [{ name: 'mingdao-tcm-0.1.99-sources.tar.gz', sha256: 'a'.repeat(64) }] }));
    } else { res.writeHead(404); res.end(); }
  }, async (siteUrl) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tcm-upd-'));
    const d = makeUpdateDeps((opts) => (String(opts.message).includes('找不到适配本机') ? { response: 0 } : {}));
    try {
      const r = await installFromSiteFlow({
        siteUrl, latest: '0.1.99', cur: '0.1.0', platform: 'darwin', arch: 'x64',
        downloadsDir: dir, fetchImpl: fetchJsonInsecure, httpsGet: httpsGetInsecure,
        showBox: d.showBox, openExternal: d.openExternal, shell: d.shell, setProgressBar: d.setProgressBar,
      });
      assert.equal(r.ok, false);
      assert.equal(r.reason, 'no-artifact');
      assert.ok(d.boxes.some((b) => /找不到适配本机/.test(String(b.message))), '应说明找不到适配本机的安装包');
      assert.deepEqual(d.opened, [siteUrl + '/'], '选「打开下载页」应打开站点');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

await testAsync('★ installFromSiteFlow：取清单失败 → 不抛错、给提示（mj 回归的真执行版）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tcm-upd-'));
  const d = makeUpdateDeps();
  try {
    const r = await installFromSiteFlow({
      siteUrl: 'https://127.0.0.1:1', latest: '0.1.99', cur: '0.1.0', platform: 'darwin', arch: 'x64',
      downloadsDir: dir,
      fetchImpl: async () => { throw new Error('network down'); },
      httpsGet: httpsGetInsecure,
      showBox: d.showBox, openExternal: d.openExternal, shell: d.shell, setProgressBar: d.setProgressBar,
    });
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'no-artifact');
    assert.ok(d.boxes.some((b) => /找不到适配本机/.test(String(b.message))), '清单失败也应给用户反馈');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

await testAsync('★ installFromSiteFlow：Linux deb → 弹「更新已就绪（deb 形态）」并引导 AppImage', async () => {
  const payload = Buffer.from('fake-deb');
  const sha = crypto.createHash('sha256').update(payload).digest('hex');
  const fileName = 'mingdao-tcm-0.1.99-amd64.deb';
  await withHttpsServer((req, res) => {
    if (req.url === '/api/downloads') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ version: '0.1.99', files: [{ name: fileName, sha256: sha }] }));
    } else if (req.url === `/downloads/${fileName}`) {
      res.writeHead(200, { 'content-length': payload.length }); res.end(payload);
    } else { res.writeHead(404); res.end(); }
  }, async (siteUrl) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tcm-upd-'));
    const d = makeUpdateDeps((opts) => (opts.title === '更新已就绪（deb 形态）' ? { response: 1 } : {}));
    try {
      const r = await installFromSiteFlow({
        siteUrl, latest: '0.1.99', cur: '0.1.0', platform: 'linux', arch: 'x64', appImage: false,
        downloadsDir: dir, fetchImpl: fetchJsonInsecure, httpsGet: httpsGetInsecure,
        showBox: d.showBox, openExternal: d.openExternal, shell: d.shell, setProgressBar: d.setProgressBar,
      });
      assert.equal(r.ok, true);
      assert.equal(r.action, 'deb');
      assert.ok(d.boxes.some((b) => b.title === '更新已就绪（deb 形态）'), '应提示 deb 需权限并引导 AppImage');
      assert.equal(d.openPaths[0], path.join(dir, fileName), '选「打开 deb 安装包」应打开文件');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

await testAsync('★ downloadInstallerFile：拒绝非 https 下载地址（M-2）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tcm-upd-'));
  try {
    await assert.rejects(
      () => downloadInstallerFile({ url: 'http://example.com/a.dmg', name: 'a.dmg', dir, expectedSha256: 'a'.repeat(64) }),
      /拒绝非 https/,
    );
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

await testAsync('★ installHint：三个平台给出各自的下一步', async () => {
  assert.match(installHint('/tmp/a.dmg', 'darwin'), /打开 dmg/);
  assert.match(installHint('/tmp/a.exe', 'win32'), /启动安装程序/);
  assert.match(installHint('/tmp/a.deb', 'linux'), /sudo dpkg -i/);
  assert.match(installHint('/tmp/a.AppImage', 'linux'), /chmod \+x/);
});

console.log(`\n结果：通过 ${passed}，失败 ${failed}`);
process.exit(failed ? 1 : 0);
