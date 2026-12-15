# Iceberg Probe — 本机零安装 · 远程与 VPS 测试部署指南

本方案让你**无需在本地电脑安装 Node 22 / Playwright / JDK / Android SDK / Nginx**，所有测试与体验均在 **VPS 容器**与 **GitHub Actions 云端**完成：

| 测试场景 | 运行位置 | 宿主机依赖 |
| --- | --- | --- |
| 在线交互体验（发起人工作台 + 手机/网页受访端 + X-Ray） | VPS（`deploy/vps-docker.sh` 或 `docker-compose.yml`） | 仅需 Docker（无需额外装 `docker-compose`） |
| 162 单测 + 48 条浏览器 E2E + Android APK 编译 | GitHub Actions（`build-android.yml`） | 零本机依赖 |
| Docker 容器端到端冒烟 + 智能体评测（Mock / Persona / 真实 LLM）+ 一键更新 VPS | GitHub Actions（`remote-ops.yml`） | 零本机依赖 |

---

## 零、纯 Docker 单容器快速模式（适合宿主机未装 `docker compose` 或 `443` 端口已被占用的 VPS）

- **初始化 `.env.vps`（自动复用已有 `.env` 密钥并生成 44 位会话静态加密密钥，不输出明文）**：
  ```bash
  bash deploy/init-env-vps.sh http://<VPS_IP> 80
  ```
- **启动容器并一键验收（健康检查 + 安全头 + 签发 `icb_...` 至 `0600` 文件 + 远程回归）**：
  ```bash
  ./deploy/vps-docker.sh up
  ./deploy/verify-vps.sh 80
  ```
- **查看发起人登录凭证（`icb_...` 明文仅保存在仓库外部 `0600` 文件中）**：
  ```bash
  ssh <your-vps-host> "cat ~/.config/iceberg-probe/initiator-credential.txt"
  ```
- **本机浏览器免开公网防火墙立即访问（推荐 · SSH 本地隧道）**：
  在本机终端运行：
  ```bash
  ssh -N -L 4173:127.0.0.1:80 <your-vps-host>
  ```
  保持窗口开启，本机浏览器打开 `http://127.0.0.1:4173/initiator` 即可登录测试（前端会自动按当前浏览器 Origin 生成同源受访短链 `/s/<token>`）。
- **手机或外网直连访问**：若 VPS 云防火墙未放行 `tcp:80`，在云控制台放行 `tcp:80` 后即可通过 `http://<VPS_IP>` 直接访问（无需重启容器）。
- **日常管理命令（在 VPS 仓库目录下）**：
  ```bash
  ./deploy/vps-docker.sh status                        # 查看容器状态
  ./deploy/vps-docker.sh logs                          # 查看实时日志
  ./deploy/vps-docker.sh up                            # 重新构建镜像并更新容器（保留 SQLite 数据卷）
  ./deploy/vps-docker.sh create-initiator "新工作台"   # 额外签发新的 icb_... 凭证
  ./deploy/verify-vps.sh 80                            # 一键重跑接口鉴权与 177 条自动化回归测试
  ```

---

## 一、VPS 一键容器化部署（在线交互体验）

### 1. 拉取代码并生成 `.env.vps`

SSH 登录 VPS（确保已装好 `docker` 与 `docker compose`）后执行：

```bash
git clone https://github.com/softkk126forliu/iceberg-probe.git
cd iceberg-probe
cp .env.vps.example .env.vps

# 自动生成 32 字节强随机密钥写入 ICEBERG_HISTORY_ENCRYPTION_SECRET
sed -i "s|replace_me_with_openssl_rand_base64_32_secret|$(openssl rand -base64 32)|" .env.vps
```

编辑 `.env.vps` 配置访问地址与模型模式：

- **访问地址（二选一）**：
  - **有域名（推荐，同时支持 Web 与手机真机 APK）**：将域名 A 记录指向 VPS IP，在 `.env.vps` 中设置：
    ```ini
    CADDY_SITE_ADDRESS=probe.your-domain.com
    ICEBERG_PUBLIC_BASE_URL=https://probe.your-domain.com
    ```
    Caddy 会自动申请并续期 Let's Encrypt HTTPS 证书（需开放 VPS 防火墙 `80` 和 `443` 端口）。
  - **暂无域名（仅用 VPS 公网 IP 测 Web 界面）**：
    ```ini
    CADDY_SITE_ADDRESS=:80
    ICEBERG_PUBLIC_BASE_URL=http://<你的VPS公网IP>
    ```
- **模型模式（二选一）**：
  - **先跑零成本全链路验证**：保持 `LLM_MODE=mock`（无需填 API Key，秒级返回确定性引导回复，危机正则熔断与 PII 脱敏拦截照常生效）。
  - **接入真实双模型体验**：将 `LLM_MODE=openrouter` 并填入 `OPENROUTER_API_KEY=sk-or-v1-...`。

### 2. 启动容器并签发发起人登录凭证

```bash
# 构建并后台启动（统一 Web+SQLite 容器 + Caddy 反代容器）
docker compose --env-file .env.vps up -d --build

# 确认健康检查通过（应返回 {"status":"ok","schema_version":...}）
docker compose exec iceberg node -e "fetch('http://127.0.0.1:4173/health').then(r=>r.text()).then(console.log)"

# 创建首个发起人账号并打印一次性 API 凭证（icb_...，请复制保存！）
docker compose exec iceberg node deploy/create-initiator.mjs "我的测试工作台"
```

### 3. 浏览器与手机全流程实测清单

1. **发起人建探针**：浏览器打开 `<ICEBERG_PUBLIC_BASE_URL>/initiator`，粘贴上一步输出的 `icb_...` 凭证登录，创建一条委托探针并复制受访短链（或直接用手机扫页面二维码）。
2. **受访端免登录对话**：在手机浏览器或电脑无痕窗口打开短链 `/s/<token>`，发送多轮消息（也可测试顶部冰山节点抽屉手改节点、底部候选气泡、逃生开关收口）。
3. **逐节点核准与 PII 脱敏测试**：对话包含手机号（如 `13812345678`）后进入核准页，体验默认全不选（Default Opt-Out）、逐条勾选与所见即所得脱敏预览并提交。
4. **工作台验收与 X-Ray 透视**：回到发起人工作台刷新，查看已交付的脱敏简报与 X-Ray 收敛信号/配额用量汇总。

---

## 二、GitHub Actions 云端自动化测试、评测与 APK 打包

将新增的远程部署文件推送到 GitHub 后（不要提交 `.env.vps`），无需在本机运行任何测试命令：

### 1. 全量回归 + 编译直连你 VPS 的 Android APK
1. 打开 GitHub 仓库 → **Settings → Secrets and variables → Actions → Variables**，新建 Repository variable：
   - Name: `ICEBERG_API_ORIGIN`
   - Value: `https://probe.your-domain.com`（注意：Android 壳强制要求 `https://`，无尾部斜杠）
2. 进入仓库 **Actions → Build & Verify Android Shell → Run workflow**：
   - 云端自动跑完 **162 条单元测试 + 15 条评测单测 + 48 条 Chromium E2E 测试**；
   - 运行结束后在页面底部 **Artifacts** 下载 `iceberg-probe-debug-<sha>`，解压安装到安卓手机即可直接与你的 VPS 后端联调。

### 2. 云端容器冒烟、智能体评测与一键 SSH 更新 VPS
进入仓库 **Actions → Remote Test, Eval & VPS Deploy → Run workflow**：
- **`verify_docker = true`**：在 GitHub 云端构建生产 `Dockerfile` 并自动跑完「启动容器 → 签发 `icb_` 凭证 → 创建探针 → 兑换短链 → 推进对话轮次」端到端冒烟断言。
- **`eval_mode`**：
  - `mock` / `personas`：零成本运行离线标注集与 4 类高防御受访者模拟对打评测，结果直接输出在 Actions 页面 Summary 中；
  - `real`：在仓库 **Secrets** 配置 `OPENROUTER_API_KEY` 后，可在云端运行真实双模型对照评测与成本门槛检查。
- **`deploy_to_vps = true`（可选）**：若在仓库 **Secrets** 配置了 `VPS_HOST`、`VPS_USER`、`VPS_SSH_KEY`、`VPS_KNOWN_HOSTS`（可选 `VPS_PORT`、`VPS_APP_DIR`），勾选后可在 Docker 冒烟测试通过后自动 SSH 到 VPS 拉取最新代码并执行 `docker compose --env-file .env.vps up -d --build`。
