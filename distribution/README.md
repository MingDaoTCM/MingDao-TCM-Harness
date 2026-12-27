# 分发链路（抄自 DISTRIBUTION-PLAYBOOK.md）

架构（手册 §2）：**构建 → OSS（单一集散地）→ 各地 302/直供 → 用户**。
本目录只放**服务器端配置**（不含任何密钥 ✓），便于审计与重建。

| 文件 | 作用 |
| --- | --- |
| `hk-source-tcm.conf` | 香港源站 `tcm.mingdao.ai`：安装包（deb/dmg/exe/AppImage）**302 到 OSS**；`latest*.yml` 与 mac 更新用的 `.zip` **保持本地**（不拿自动更新链路冒险）|
| `shenzhen-mirror-mingdaotcm.conf` | 深圳镜像 `mingdaotcm.southdns.com`：`/downloads/` **本地优先**（18MB/s），没有就 **302 到 OSS**；页面与 API 直通代理 |
| `../scripts/oss-sync.mjs` | 零依赖 OSS 客户端（V1 签名，put/get/head/ls）|

## 实测状态（2026-11-07）

| 组件 | 状态（2026-12-27 更新）|
| --- | --- |
| OSS 客户端 | ✅ put/head/get/ls 往返通过 |
| OSS 内容 | ✅ 由 CI 自动灌入（MirrorSync workflow_run），最新 v0.1.47 |
| 深圳镜像 | ✅ `https://mingdaotcm.southdns.com/` 200；`/downloads/*.deb` → **302 → OSS → 206 真实字节** |
| 香港源站 302 | ✅ `/downloads/*.deb` → 302；`latest.yml` / `*.zip` 仍 200 本地 |
| CI 直传 OSS | ✅ 已做（4 条 `OSS_*` Secrets 已配）|
| 页面就近选择 | ✅ 已做（静态就近 + `?mirror=1/0` 覆盖）|

## 香港证书续期（2026-12-27 踩坑记录）

acme.sh 续期 tcm.mingdao.ai 的配置**必须**与当前 `/opt/web` 布局一致：

- `Le_Webroot` = `/opt/web/openresty/root`（容器内 `/usr/share/nginx/html`）
- `Le_RealKeyPath` / `Le_RealFullChainPath` = `/opt/web/openresty/conf/ssl/tcm.mingdao.ai.{key,crt}`
- `Le_ReloadCmd` = `docker exec openresty-standalone /usr/local/openresty/nginx/sbin/nginx -s reload`

踩过的坑：服务器 2026-11 从 `/opt/1panel` 布局迁到 `/opt/web` 后，acme.sh 配置里仍是旧路径 →
webroot 验证 404、证书安装目录不存在 → 证书 12-22 过期未被发现，v0.1.47 的 publish
在最后的 `curl /api/latest` 校验退出码 60。已修并续期（到期 2027-03-27）。

**改服务器目录结构时必须同步改 acme.sh 配置**；建议加一个到期告警/监控。

## 待办

1. **轮换曾出现在对话里的凭据**（OSS AK/SK、平台 token）。
2. **证书到期告警**：目前只有 acme.sh cron 自动续期，失败时无人知道（这次就是过期 5 天才发现）。
