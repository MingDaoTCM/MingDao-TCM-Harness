// 桌面版的「编排层」—— 纯 Node，**不依赖 Electron**。
//
// 为什么单独拆出这一层：Electron 启动需要图形环境，而开发/CI 机器常常没有 X server
// （本机就是：连内核自带的桌面冒烟都 SIGSEGV）。把「起内核 + 起问诊台代理」这段真正的逻辑
// 放在纯 Node 里，就能在没有图形环境的地方**端到端验证它**（见 test/desktop-orchestrator.test.mjs）；
// main.js 只保留「开窗口 / 托盘 / 菜单」这些非 Electron 不可的部分。
//
// 与内核自带 desktop/ 的关系：**同源不同壳**。内核桌面版打开的是内核 WebUI；
// 这里打开的是本项目的问诊台（带患者名册/随访提醒的那个独立前端）。
import crypto from 'node:crypto';
import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const APP_NAME = '明道中医 · 问诊台';

/**
 * 桌面版的数据目录覆盖 —— 给 **GUI** 用的：给一个窗口应用设环境变量太别扭
 * （启动器、桌面项、双击图标各有各的传参方式，用户多半设不上）。
 *
 *   ~/.mingdao-tcm-desktop.json   →   { "home": "/home/you/.mingdao-tcm" }
 *
 * 读不到 / 不是合法 JSON / 字段不对 → 空串，交给后面的优先级继续兜。
 */
export function desktopConfigHome() {
  try {
    const p = path.join(os.homedir(), '.mingdao-tcm-desktop.json');
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    return typeof j?.home === 'string' ? j.home.trim() : '';
  } catch { return ''; }
}

/**
 * 应用根目录（其下应有 `layer/` 与 `tools/tcm-ui/`）。
 * 打包后是 `resources/app`；开发态就是仓库根 —— 两者内部结构一致，
 * 所以 `tcm-data.mjs` 里那句 `../../layer/packs/tcm/pack.mjs` 在哪都成立。
 * @param {{here?:string, resourcesPath?:string, packaged?:boolean}} [opts]
 */
export function resolveAppRoot(opts = {}) {
  if (opts.packaged && opts.resourcesPath) return path.join(opts.resourcesPath, 'app');
  const here = opts.here || path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, '..', '..', '..'); // desktop → tcm-ui → tools → 仓库根
}

/**
 * 内核检出目录。优先级：显式传入 > `MINGDAO_KERNEL` > 打包内置 `resources/kernel` > 开发态工作区同级。
 * @param {{appRoot?:string, explicit?:string, resourcesPath?:string}} [opts]
 * @returns {string|null}
 */
export function resolveKernelRoot(opts = {}) {
  const cands = [];
  if (opts.explicit) cands.push(opts.explicit);
  if (process.env.MINGDAO_KERNEL) cands.push(process.env.MINGDAO_KERNEL);
  if (opts.resourcesPath) cands.push(path.join(opts.resourcesPath, 'kernel'));
  if (opts.appRoot) cands.push(path.resolve(opts.appRoot, '..', 'MingDao-Harness'));
  for (const c of cands) {
    if (c && fs.existsSync(path.join(c, 'src', 'web', 'server.js'))) return path.resolve(c);
  }
  return null;
}

/** 判断 src（文件或目录里的 pack.mjs/dify.mjs）是否比 dst 新，需要重装 */
function needsInstall(src, dst) {
  const key = (p) => {
    try { return fs.statSync(p).isDirectory() ? path.join(p, 'pack.mjs') : p; } catch { return null; }
  };
  const s = key(src);
  if (!s) return false;
  const d = key(dst);
  try {
    if (!d || !fs.existsSync(d)) return true;
    const a = fs.statSync(s);
    const b = fs.statSync(d);
    return a.size !== b.size || a.mtimeMs > b.mtimeMs + 1000;
  } catch { return true; }
}

/**
 * 把**打包进来的垂域层**（Pack + 自定义 Provider）装进 `$MINGDAO_HOME`。
 *
 * 为什么必须有这一步：内核只从 `$MINGDAO_HOME/packs`、`$MINGDAO_HOME/providers` 加载扩展，
 * 而打包产物把它们放在 `resources/app/layer/...`。此前没有任何一步做"安装"，
 * 于是在一台干净机器上打开桌面版得到的是**裸内核**：
 *   · 没有 `pack__tcm__*` 工具（患者识别/落盘/复诊对比全都没有）
 *   · 没有 dify provider，`config.provider` 还是内核默认的 `deepseek`
 *   → 问诊正文由 DeepSeek 直连生成，**根本不碰 Dify 工作流**，病历也不会落盘。
 * 探针实测（全新空 home）：`packs/` 不存在、`providers/` 为空、`provider=deepseek`。
 *
 * 幂等：内容一致就不动；源更新（重新打包）才覆盖。
 * @returns {{pack:string, provider:string, home:string}}
 */
export function installLayer({ home, appRoot }) {
  const out = { home, pack: 'unknown', provider: 'unknown' };
  const jobs = [
    { key: 'pack', src: path.join(appRoot, 'layer', 'packs', 'tcm'), dst: path.join(home, 'packs', 'tcm') },
    { key: 'provider', src: path.join(appRoot, 'layer', 'providers', 'dify.mjs'), dst: path.join(home, 'providers', 'dify.mjs') },
  ];
  for (const j of jobs) {
    try {
      if (!fs.existsSync(j.src)) {
        // 源缺失 = 这个安装包本身是残缺的（打包 filter 漏了目录就会这样）。
        // **必须抛**：悄悄跳过的话，下一步就是"provider 指向 dify 但模块不在"，
        // 表现要么是启动直接失败、要么是问诊绕过 Dify —— 后者正是用户报的那件事。
        throw new Error(`安装包缺少 ${path.relative(appRoot, j.src)}（打包 extraResources 的 filter 是否漏了这一项？）`);
      }
      if (!needsInstall(j.src, j.dst)) { out[j.key] = '已就位'; continue; }
      fs.mkdirSync(path.dirname(j.dst), { recursive: true });
      fs.rmSync(j.dst, { recursive: true, force: true });
      fs.cpSync(j.src, j.dst, { recursive: true });
      out[j.key] = fs.existsSync(j.dst) ? '已安装' : '安装失败';
    } catch (e) {
      if (String(e?.message || '').includes('安装包缺少')) throw e; // 残缺包：不吞
      out[j.key] = `失败：${e?.message || e}`;
    }
  }
  return out;
}

/** 垂域层装进 home 之后**必须存在**的文件（相对 home）。少任何一个，内核就加载不到对应扩展。 */
export const REQUIRED_LAYER_FILES = [
  path.join('providers', 'dify.mjs'),
  path.join('packs', 'tcm', 'pack.mjs'),
  path.join('packs', 'tcm', 'pack.json'),
];

/**
 * 断言垂域层真的装进了 home（审计 v0.1.40 R-1）。
 *
 * **为什么看文件、不看 `installLayer` 的返回值**：
 * 返回值是给人读的措辞（`'已安装'` / `'失败：EPERM…'`）—— 拿它做判断等于把契约交给文案。
 * 要断言的事实是"这几个文件在不在"，与 `kernel-sentinel`（断言 Pack 真的挂载、
 * 而不是只断言它被声明）是同一个思路。
 *
 * **为什么缺失时必须抛、不能只 warn**：
 * 文件缺失时内核会抛「服务商 "dify" 缺少 baseUrl，请运行 mingdao init 重新配置」——
 * 而 `mingdao init` 是**重配 API Key** 的向导，照做一百遍也不会让文件出现。
 * 报错一旦把人指向修不好的方向，后面所有的排障时间都是纯浪费。
 *
 * @param {{home:string, appRoot:string, layer?:{pack?:string, provider?:string}}} a
 * @throws {Error} 缺少必需文件时；错误信息里必须点明「与 API Key 无关」
 */
export function verifyLayerInstalled({ home, appRoot, layer = {} }) {
  const missing = REQUIRED_LAYER_FILES.filter((rel) => !fs.existsSync(path.join(home, rel)));
  if (!missing.length) return;
  const state = `Pack ${layer.pack || '未知'} · Provider ${layer.provider || '未知'}`;
  throw new Error(
    `垂域层安装失败：数据目录里缺少 ${missing.join('、')}\n`
    + `安装态：${state}\n`
    + `数据目录：${home}\n`
    + `安装包内应有：${path.join(appRoot, 'layer')}\n`
    + '可能原因：安装包不完整（打包 filter 漏了 layer/ 下的目录）、磁盘空间不足、'
    + '或安全软件拦截了文件写入。\n'
    + '⚠ 这与 API Key 无关 —— 运行 mingdao init 无法修复本问题。',
  );
}

/**
 * 只在**配置是本应用刚建出来**的时候，把 provider 指向 Dify（路线 A）。
 * 医师自己改过配置（hadConfig=true）就绝不动 —— 那是他的选择。
 * @returns {boolean} 是否写了
 */
export function pointConfigAtDify(home) {
  const p = path.join(home, 'config.json');
  try {
    const cfg = JSON.parse(fs.readFileSync(p, 'utf8'));
    // 裸内核默认 deepseek 直连；本产品的问诊正文与知识库在 Dify 工作流里（路线 A），
    // 留在 deepseek 就等于"问诊不经过知识库、也不触发垂域工具链"。
    if (!cfg.provider || cfg.provider === 'deepseek') {
      cfg.provider = 'dify';
      cfg.model = 'dify-chatflow';
      // ⚠ 必须删掉顶层 baseUrl：内核的 resolveProviderConfig 是
      //   `baseUrl = cfg.baseUrl || <服务商预设>.baseUrl`，顶层值会**压过**目标模型自己的地址。
      //   内核建最小配置时会写上 `https://api.deepseek.com/v1`，若留着，它会被当成
      //   **Dify 的端点**（provider 的 pc.baseUrl）→ 请求发去 DeepSeek，仍然碰不到 Dify。
      //   dify.mjs 的注释里就写着「config.json 里不要写顶层 baseUrl」，这里照办。
      delete cfg.baseUrl;
      fs.writeFileSync(p, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
      return true;
    }
    return false;
  } catch { return false; }
}

/** 桌面版自己的版本号（界面上的「检查更新 / 关于」要显示它） */
export function readAppVersion(appRoot) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(appRoot, 'tools', 'tcm-ui', 'desktop', 'package.json'), 'utf8'));
    return String(j.version || '');
  } catch { return ''; }
}

/**
 * 按平台/架构从站点清单里挑出**该下的那个安装包**。
 *
 * 为什么需要它：electron-updater 在部分场景不生效（Linux 的 deb、未以 AppImage 启动、
 * 或某些签名/公证组合），此时**不能只给个链接让医师自己去网页找**（用户实测就是这么反馈的）。
 * 回退路径必须自己会挑包、自己会下。
 *
 * @param {{name?:string}[]} files 站点清单（/api/downloads 的 files）
 * @param {string} platform process.platform
 * @param {string} arch process.arch
 * @param {{appImage?:boolean}} [hint] 以 AppImage 方式运行时优先 AppImage，否则优先 deb
 * @returns {string} 文件名；挑不出返回空串（调用方据此说明，不要瞎猜一个）
 */
export function pickArtifact(files, platform, arch, hint = {}) {
  const list = (files || []).map((f) => String(f?.name || '')).filter(Boolean);
  const find = (re) => list.find((n) => re.test(n)) || '';
  if (platform === 'darwin') return arch === 'arm64' ? find(/arm64\.dmg$/i) : find(/x64\.dmg$/i);
  if (platform === 'win32') return find(/setup-.*x64\.exe$/i) || find(/\.exe$/i);
  if (platform === 'linux') {
    const app = find(/x86_64\.AppImage$/i) || find(/\.AppImage$/i);
    const deb = find(/amd64\.deb$/i) || find(/\.deb$/i);
    if (arch === 'arm64') return find(/arm64\.(AppImage|deb)$/i);
    return hint.appImage ? (app || deb) : (deb || app);
  }
  return '';
}

/** 版本比较：只认前 3 段数字，预发布后缀忽略（内部发布不玩 rc） */export function versionGt(a, b) {
  const seg = (v) => String(v || '').replace(/^v/, '').split(/[.\-+]/).map((n) => parseInt(n, 10) || 0);
  const pa = seg(a);
  const pb = seg(b);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) > (pb[i] || 0)) return true;
    if ((pa[i] || 0) < (pb[i] || 0)) return false;
  }
  return false;
}

/**
 * 从站点清单里取指定文件的 sha256（C-3 下载校验用）。
 *
 * **为什么单独抽成纯函数**：取 sha256 的匹配逻辑不能埋在 Electron 壳里 —— 埋进去就只能靠
 * 正则 grep 源码"看起来调用了"，而 2026-11 就栽过一次（S-1）：`mj` 用块级 `const` 声明、
 * 第二个 try 块引用 → ReferenceError → 更新功能在真机崩溃，静态测试却全绿。
 * 抽成纯函数后，测试才能真正**执行**它，而不是"看见它"。
 *
 * @param {{name?:string, sha256?:string}[]|null|undefined} files 站点清单（/api/downloads 的 files）
 * @param {string} name 要下载的文件名
 * @returns {string} 匹配到的 sha256（小写）；找不到返回空串（调用方据此 fail-closed，不安装无校验的包）
 */
export function pickSha256(files, name) {
  const want = String(name || '').trim();
  if (!want) return '';
  const hit = (Array.isArray(files) ? files : []).find((f) => f && String(f.name || '') === want);
  return String(hit?.sha256 || '').trim().toLowerCase();
}

/**
 * 「检查更新」的**逻辑**（纯 Node，可测；Electron 那边只负责弹窗）。
 *
 * 站点侧的 `/api/latest` 免登录、且只回版本号（不泄露下载区）。
 * **永不抛错**：查不到就返回 `unknown`，由调用方把原因说给用户听 ——
 * 「点了没反应」比「查不到」糟得多（上游桌面版为此外门修过一次）。
 *
 * @param {{siteUrl:string, current:string, timeoutMs?:number, fetchImpl?:typeof fetch}} o
 * @returns {Promise<{status:'newer'|'current'|'unknown'|'disabled', current:string, latest:string, reason?:string}>}
 */
export async function checkForUpdate(o) {
  const current = String(o?.current || '');
  if (process.env.MINGDAO_TCM_NO_AUTOUPDATE === '1') return { status: 'disabled', current, latest: '' };
  const site = String(o?.siteUrl || '').replace(/\/+$/, '');
  if (!site) return { status: 'unknown', current, latest: '', reason: '未配置站点地址' };
  const doFetch = o?.fetchImpl || fetch;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), Number(o?.timeoutMs) || 8000);
  try {
    const r = await doFetch(`${site}/api/latest`, { signal: ac.signal, cache: 'no-store' });
    if (!r.ok) return { status: 'unknown', current, latest: '', reason: `HTTP ${r.status}` };
    const j = await r.json();
    const latest = String(j?.version || '').trim();
    if (!latest) return { status: 'unknown', current, latest: '', reason: '站点上还没有已发布的安装包' };
    return { status: versionGt(latest, current) ? 'newer' : 'current', current, latest };
  } catch (e) {
    return {
      status: 'unknown', current, latest: '',
      reason: e?.name === 'AbortError' ? '请求超时' : (e?.message || String(e)),
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 起整套应用：内核 WebUI（随机端口）+ 问诊台薄代理（同进程）。
 *
 * 为什么同进程起代理：桌面版不该再 spawn 一个 node 子进程去管生命周期（退出时容易留孤儿）。
 * token 由这里生成并**只在本进程内**交给代理 —— 浏览器永远拿不到它。
 *
 * @param {{appRoot?:string, kernelRoot?:string, home?:string, uiPort?:number, host?:string, quiet?:boolean}} [opts]
 * @returns {Promise<{appRoot:string, kernelRoot:string, home:string, layer:any, kernelPort:number, kernelUrl:string, uiUrl:string, uiPort:number, close:()=>Promise<void>}>}
 */
export async function startApp(opts = {}) {
  const appRoot = opts.appRoot || resolveAppRoot({});
  const kernelRoot = opts.kernelRoot || resolveKernelRoot({ appRoot });
  if (!kernelRoot) {
    throw new Error('找不到 MingDao-Harness 内核检出：设 MINGDAO_KERNEL，或把内核放进打包产物的 resources/kernel');
  }
  const host = String(opts.host || '127.0.0.1');

  // 先只加载 config 模块（它是纯模块，数据目录在**调用时**才解析），
  // 用它算出 home，再把 MINGDAO_HOME 定下来，最后才加载 WebUI。
  let cfgMod = null;
  try { cfgMod = await import(pathToFileURL(path.join(kernelRoot, 'src', 'config.js')).href); } catch { /* 老内核没这个模块也不该挡住启动 */ }

  // ── 数据目录：**以内核自己的解析为准**，界面复用同一个值 ──────────────────
  // 为什么不能各算一次：内核用的是 `process.env.MINGDAO_HOME || ~/.mingdao`
  // （src/config.js 的 mingdaoHome）。而桌面版里 MINGDAO_HOME **通常是空的** ——
  // 于是内核用 ~/.mingdao，界面却拿到空串 → 名册/提醒直接报「未配置数据目录」。
  // 这个组合在命令行下恰好不出现（启动脚本会设 MINGDAO_HOME），所以本机与单测都没暴露，
  // 是 2026-09-23 用户装上桌面版才照出来的。收口办法：向内核要它解析的结果。
  //
  // 优先级：显式传入 > MINGDAO_HOME 环境变量 > 桌面版配置文件 > 内核默认。
  const home = String(
    opts.home
    || process.env.MINGDAO_HOME
    || desktopConfigHome()
    || (typeof cfgMod?.mingdaoHome === 'function' ? cfgMod.mingdaoHome() : '')
    || '',
  ).trim();
  if (!home) throw new Error('解析不出数据目录（MINGDAO_HOME / 桌面版配置 / 内核 mingdaoHome()）——界面将读不到患者数据');

  // ★ 把 home **回写进环境变量**，让内核也用同一个目录。
  //   否则一旦 home 来自 `~/.mingdao-tcm-desktop.json`（或 opts.home），就会分叉：
  //   我们把 Pack/Provider 装进 home，内核却去 `~/.mingdao` 找扩展 —— 装了等于没装，
  //   表现为"问诊不走 Dify、病历不落盘"，而且**没有任何报错**。
  //   必须在加载 WebUI 之前设好（内核在启动时读它）。
  process.env.MINGDAO_HOME = home;

  // ① 内核 WebUI：随机端口，被占用就换（与内核 desktop/ 同一套做法）
  const serverMod = await import(pathToFileURL(path.join(kernelRoot, 'src', 'web', 'server.js')).href);

  // 首启自检：没有 config.json 时让内核建一份最小可用的，
  // 否则桌面版第一次打开会直接报「配置缺失」——正是我们要消灭的「先跑终端」那一步。
  // 记下"本来有没有" —— 下面要据此决定是否把 provider 指向 Dify（**只对新建的**配置动手，
  // 不覆盖医师自己改过的选择）。
  const hadConfig = fs.existsSync(path.join(home, 'config.json'));
  try { cfgMod?.ensureMinimalConfig?.(); } catch { /* 建不出来也不该挡住窗口 */ }

  // ── 把**打包进来的垂域层**装进 home ─────────────────────────────────────
  // 这一段是 2026-09-24 用户报「似乎没有调用 Dify 工作流」的根因：
  // 内核从 `$MINGDAO_HOME/packs` 与 `$MINGDAO_HOME/providers` 加载扩展，而打包产物把
  // Pack / Provider 放在 `resources/app/layer/...`。此前**没有任何一步把它们装进 home** ——
  // 于是在一台干净机器上打开桌面版，得到的是一个**裸内核**：
  // 没有 tcm 工具、没有 dify provider，provider 还是内核默认的 deepseek，
  // 问诊正文直接由 DeepSeek 生成，**根本不碰 Dify 工作流**，患者数据也就永远不会落盘。
  // 探针实测（全新空 home）：packs/ 不存在、providers/ 为空、config.provider=deepseek。
  const layer = installLayer({ home, appRoot });
  if (!hadConfig) pointConfigAtDify(home);

  // ── R-1（审计 v0.1.40 §3.1）：装完立刻**自检文件是否真的在位**，别信返回值措辞 ──
  //
  // 为什么必须在起内核**之前**拦：
  //   文件缺失时内核会抛 `服务商 "dify" 缺少 baseUrl，请运行 mingdao init 重新配置。`
  //   —— 而 `mingdao init` 是**重配 API Key** 的向导。医师照着做一百遍也不会让
  //   `providers/dify.mjs` 出现：**报错把人指向了永远修不好的方向**。
  //   2026-11 实测确认这条链（2×2 矩阵）：providers/dify.mjs 不在 + 顶层 baseUrl 已被
  //   pointConfigAtDify 删掉 ⇒ createProvider 才走到 `if (!pc.baseUrl) throw`
  //   （MingDao-Harness src/providers/index.js:683-701 —— 自定义模块存在时会先 return）。
  //
  // 抽查逻辑抽成导出函数，是为了能被**离线单测**：埋在这里就只能靠端到端偶然撞上，
  // 而端到端在本机受沙箱限制（cpSync 可能被拦），撞上了也未必报得清。
  verifyLayerInstalled({ home, appRoot, layer });

  const authToken = crypto.randomBytes(16).toString('hex');
  let kernelPort = 0;
  for (let attempt = 0; attempt < 6 && !kernelPort; attempt++) {
    const p = 40000 + Math.floor(Math.random() * 20000);
    try {
      await serverMod.runWebServer({ host, port: p, authToken });
      kernelPort = p;
    } catch (e) {
      if (e?.code === 'EADDRINUSE') continue;
      throw e;
    }
  }
  if (!kernelPort) throw new Error('内核 WebUI 启动失败：随机端口连续 6 次都被占用');

  // 真正的安装失败已在上面自检里抛出去了（main.js 的 boot → fail → dialog.showErrorBox，
  // 医师看得见）。这里只剩"装上了，但可能装的是旧版"这一种情形需要留日志。
  // 判据仍然是返回值措辞，但**只用于打日志、不用于做判断** —— 让它错了也不会放过致命情形。
  if (opts.quiet === false) {
    console.warn(`[TCM] 垂域层：Pack ${layer.pack} · Provider ${layer.provider}（数据目录 ${home}）`);
  }

  // ② 问诊台代理（从 appRoot 动态加载 —— 打包前后布局一致，见 resolveAppRoot 的说明）
  const uiEntry = path.join(appRoot, 'tools', 'tcm-ui', 'server.mjs');
  if (!fs.existsSync(uiEntry)) throw new Error(`找不到问诊台入口：${uiEntry}`);
  const { startUiServer } = await import(pathToFileURL(uiEntry).href);
  const ui = await startUiServer({
    target: `http://${host}:${kernelPort}`,
    port: Number.isFinite(Number(opts.uiPort)) ? Number(opts.uiPort) : 0,
    token: authToken,
    home,
    host,
    quiet: opts.quiet !== false,
    // 界面上的「检查更新」要能说"当前 vX.Y.Z" —— 版本从桌面版自己的 package.json 读
    // 版本号优先用调用方给的（Electron 的 app.getVersion()）——打包产物**不含**
    // desktop/package.json（extraResources 排除了 desktop/**），靠读文件必空 → "版本未知"。
    currentVersion: String(opts.appVersion || '') || readAppVersion(appRoot),
  });

  return {
    appRoot,
    kernelRoot,
    home,
    layer,
    kernelPort,
    kernelUrl: `http://${host}:${kernelPort}`,
    uiUrl: ui.url,
    uiPort: ui.port,
    close: async () => { await ui.close(); },
  };
}

/**
 * 下载安装包（纯 Node，可测；Electron 壳只注入下载目录、进度与对话框）。
 *
 * 为什么从 main.js 抽出来：原实现整个埋在有 `electron` 导入的壳里，Node 测试**跑不了**，
 * 只能靠正则 grep 源码"看起来调用了" —— 2026-11 的 `mj is not defined` 事故就是这样
 * 在真机炸、测试全绿。现在这里是真能执行的代码，测试会**真的**走一遍下载 + sha256 校验。
 *
 * @param {{url:string, name:string, dir:string, onProgress?:(pct:number)=>void, expectedSha256?:string, httpsGet?:Function}} o
 * @returns {Promise<string>} 落盘路径
 */
export function downloadInstallerFile({ url, name, dir, onProgress, expectedSha256, httpsGet = https.get }) {
  return new Promise((resolve, reject) => {
    try { fs.mkdirSync(dir, { recursive: true }); } catch { /* 交给 createWriteStream 报错 */ }
    // M-2：name 来自站点清单，basename 挡 `../` 逃逸，再剥掉白名单外的字符。
    const safeName = path.basename(String(name || '')).replace(/[^\w.\u4e00-\u9fa5-]/g, '');
    if (!safeName) { reject(new Error('安装包文件名非法，拒绝下载')); return; }
    const dest = path.join(dir, safeName);
    const file = fs.createWriteStream(dest);
    let settled = false;
    const fail = (e) => {
      if (settled) return;
      settled = true;
      try { file.destroy(); } catch { /* 忽略 */ }
      try { fs.unlinkSync(dest); } catch { /* 忽略 */ }
      reject(e);
    };
    file.on('error', fail);
    const get = (u, depth = 0) => {
      if (depth > 5) { fail(new Error('重定向过多')); return; }
      // M-2：强制 https —— 明文 http 可被 MITM 无限重放/篡改；sha256 兜底的是内容完整性，不是传输。
      if (!String(u).startsWith('https:')) { fail(new Error('拒绝非 https 的下载地址：' + u)); return; }
      const req = httpsGet(u, { headers: { 'User-Agent': 'MingDaoTCM-Desktop' } }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          get(new URL(res.headers.location, u).toString(), depth + 1);
          return;
        }
        if (res.statusCode !== 200) { res.resume(); fail(new Error('HTTP ' + res.statusCode)); return; }
        const total = Number(res.headers['content-length'] || 0);
        let got = 0;
        res.on('data', (c) => {
          got += c.length;
          if (total && onProgress) onProgress(Math.floor((got / total) * 100));
        });
        res.pipe(file);
        file.on('finish', () => file.close(() => {
          if (settled) return;
          try {
            // C-3：下载完先校验 sha256 再交给安装程序；清单没给 sha256 就拒绝（fail-closed）。
            const want = String(expectedSha256 || '').trim().toLowerCase();
            if (!want) {
              try { fs.unlinkSync(dest); } catch { /* 忽略 */ }
              settled = true;
              reject(new Error('清单未提供 sha256，拒绝安装（fail-closed）'));
              return;
            }
            const gotHash = crypto.createHash('sha256').update(fs.readFileSync(dest)).digest('hex');
            if (gotHash !== want) {
              try { fs.unlinkSync(dest); } catch { /* 忽略 */ }
              settled = true;
              reject(new Error(`安装包校验失败：期望 ${want.slice(0, 16)}…，实际 ${gotHash.slice(0, 16)}…（已删除，未执行）`));
              return;
            }
            console.log('[update] sha256 校验通过 ' + gotHash.slice(0, 16) + '…');
            settled = true;
            resolve(dest);
          } catch (e) { fail(e); }
        }));
      });
      req.on('error', fail);
      req.setTimeout(30000, () => req.destroy(new Error('下载超时')));
    };
    get(url);
  });
}

/** 按平台给一句"下一步怎么做"——安装方式各平台不同，含糊其辞等于没帮上忙 */
export function installHint(dest, platform = process.platform) {
  if (platform === 'darwin') return `已下载到：\n${dest}\n\n将打开 dmg，把「明道中医」拖进「应用程序」覆盖旧版即可。`;
  if (platform === 'win32') return `已下载到：\n${dest}\n\n将启动安装程序，按提示完成后重启应用。`;
  return `已下载到：\n${dest}\n\n${dest.endsWith('.deb') ? '安装：sudo dpkg -i ' + dest : '赋予执行权限后运行：chmod +x ' + dest}`;
}

/**
 * 站点兜底更新流程（纯 Node，可测）：取清单 → 挑包 → 下载 → sha256 校验 → 提示 + 打开安装包。
 *
 * 所有 Electron 依赖（对话框、打开文件、任务栏进度、下载目录）都由调用方注入，
 * 所以测试能用**真实本地 HTTPS 服务器**跑完整流程，而不是 grep 源码。
 *
 * @param {{
 *   siteUrl:string, latest:string, cur?:string,
 *   platform?:string, arch?:string, appImage?:boolean,
 *   downloadsDir:string, fetchImpl?:Function, httpsGet?:Function,
 *   showBox?:(opts:any)=>Promise<any>, openExternal?:(url:string)=>void,
 *   shell?:{openPath:(dest:string)=>Promise<string>}, setProgressBar?:(p:number)=>void,
 * }} o
 * @returns {Promise<{ok:boolean, dest?:string, action?:string, reason?:string, error?:string}>} 永不抛错
 */
export async function installFromSiteFlow(o) {
  const {
    siteUrl, latest,
    platform = process.platform,
    arch = process.arch,
    appImage = false,
    fetchImpl = fetch,
    httpsGet = https.get,
    downloadsDir,
    showBox,
    openExternal,
    shell,
    setProgressBar,
  } = o || {};
  const site = String(siteUrl || '').replace(/\/+$/, '');
  const progress = (p) => { try { if (setProgressBar) setProgressBar(p); } catch { /* 忽略 */ } };
  const show = async (opts) => { try { return (await showBox?.(opts)) || {}; } catch { return {}; } };
  const open = (url) => { try { if (openExternal) openExternal(url); } catch { /* 忽略 */ } };

  let name = '';
  // S-1（审计 v0.1.42）：`mj` 必须是**函数级**变量，不能是第一个 try 块里的 `const`。
  // 否则第二个 try 块引用它 → ReferenceError: mj is not defined → 更新功能在真机崩溃。
  let mj = null;
  try {
    const mres = await fetchImpl(`${site}/api/downloads`, { cache: 'no-store' });
    mj = await mres.json();
    name = pickArtifact(mj?.files || [], platform, arch, { appImage });
  } catch (e) { console.warn('[update] 取清单失败：' + (e?.message || e)); }
  if (!name) {
    const x = await show({
      type: 'warning', title: '检查更新',
      message: `站点上找不到适配本机（${platform}/${arch}）的安装包`,
      detail: `可以手动打开下载页选择：${site}/`,
      buttons: ['打开下载页', '知道了'], defaultId: 0, cancelId: 1,
    });
    if (x?.response === 0) open(`${site}/`);
    return { ok: false, reason: 'no-artifact' };
  }
  try {
    progress(0.01);
    // C-3：把清单里该文件的 sha256 一起传下去，下载完先校验再交给安装程序。
    const expectSha = pickSha256(mj?.files, name);
    const dest = await downloadInstallerFile({
      url: `${site}/downloads/${encodeURIComponent(name)}`, name, dir: downloadsDir,
      onProgress: (pct) => progress(pct / 100), expectedSha256: expectSha, httpsGet,
    });
    progress(-1);
    await show({ type: 'info', title: '更新已下载', message: `v${latest} 已下载完成`, detail: installHint(dest, platform) });
    // Linux/deb：deb 形态无法免密码自动更新（装到 /opt 要提权），明确引导换成 AppImage。
    if (platform === 'linux' && /\.deb$/i.test(dest)) {
      const x = await show({
        type: 'info', title: '更新已就绪（deb 形态）',
        message: `v${latest} 已下载，但 deb 安装包需要系统权限才能装`,
        detail: [
          'deb 形态无法做到「下载后重启即更新、无需密码」——安装到 /opt 必须提权，这是安装形态决定的。',
          '',
          '上游 MingDao Harness 桌面版的做法相同：deb 只提示到官网下载。',
          '',
          '免密码自动更新的唯一形态是 AppImage：应用放在你自己的目录里，更新时就地替换，重启即新版。',
          '建议现在换成 AppImage（只需换这一次），之后的更新都不再需要密码。',
        ].join('\n'),
        buttons: ['下载 AppImage', '打开 deb 安装包', '稍后'], defaultId: 0, cancelId: 2,
      });
      if (x?.response === 0) open(`${site}/`);
      else if (x?.response === 1) { try { await shell?.openPath?.(dest); } catch { /* 忽略 */ } }
      return { ok: true, dest, action: 'deb' };
    }
    const err = await shell?.openPath?.(dest);
    if (err) { console.warn('[update] 打开安装包失败：' + err); open(`${site}/`); }
    return { ok: true, dest };
  } catch (e) {
    progress(-1);
    console.warn('[update] 下载失败：' + (e?.message || e));
    const x = await show({
      type: 'warning', title: '检查更新', message: '下载失败',
      detail: `原因：${e?.message || e}\n也可以手动打开下载页：${site}/`,
      buttons: ['打开下载页', '知道了'], defaultId: 0, cancelId: 1,
    });
    if (x?.response === 0) open(`${site}/`);
    return { ok: false, reason: 'download-failed', error: String(e?.message || e) };
  }
}
