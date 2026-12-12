# 显影 · AI 画室（haowu-image）

写一句话出图的网站。生图逻辑来自图文文章流水线（`article/gen/article.py`）：多组 OpenAI 兼容中转按顺序尝试、失败自动换下一组、有参考图走 `/images/edits`、提示词末尾追加实测过的安全串。账号和积分走 Haowu 通行证。

Node ≥ 22.13（`node:sqlite`），唯一第三方依赖 `sharp`（生成缩略图、处理参考图）。前端是原生 HTML + JS 模块。

## 功能

| 页面 | 地址 | 说明 |
| --- | --- | --- |
| 创作台 | `/` | 提示词 + AI 优化、参考图（上传 / 粘贴 / 拖入 / 用自己的作品）、风格、画幅、张数、不要文字、公开到广场；右侧按批次显示作品，出图前显示排队位置和耗时 |
| 广场 | `/explore` | 公开作品瀑布流，最新 / 热门 / 精选 + 风格筛选，点赞、下载、「做同款」（`/?remix=<作品ID>` 填好参数） |
| 后台 | `/admin` | 概览（出图量、成功率、积分消耗、各接口 24 小时成功率和耗时）、生图接口（增删改、排序、测试连接）、风格、价格与规则（价格、限额、画幅尺寸、文本模型、安全提示词、公告）、作品审核（隐藏 / 精选 / 删除，看每次接口调用记录）、用户（停用、赠送积分） |

## 运行流程

1. 用户点「显影」→ `POST /api/generations`：校验 → 每张图建一个任务 → 逐张向通行证扣费（`idemKey = gen:<任务ID>`，重试不会重复扣）→ 进队列。
2. 工作循环按「全站同时生成数」「每人同时生成数」取任务；候选 = 后台接口 × 模型，按顺序试，刚失败的候选冷却 2 分钟排到最后，每张最多试 `maxAttempts` 次。每次调用记进 `attempts` 表。
3. 出图后存原图 + 预览图（长边 1280 WebP）+ 缩略图（宽 480 WebP），列表只加载缩略图。
4. 全部失败 → 任务标失败 → 按同一 `idemKey` 退费；通行证当时连不上的，每 5 分钟补退。
5. 进程重启：生成中的任务放回队列重跑（不再扣费）。
6. 前端每 2.5 秒轮询 `POST /api/generations/status`。

最终提示词 = 用户原话 + 风格提示词 + 安全提示词 +（勾了「不要文字」时）NO_TEXT 串，见 `src/features/prompts.js`。

## 目录

```
src/
  server.js / app.js       启动；全部路由（账号、创作、图片、广场、后台）
  config.js                环境变量
  http/server-kit.js       路由、读 body、Cookie、静态文件、安全头
  db/                      连接、事务、迁移（只追加新版本）
  features/
    prompts.js             质量 / 安全 / 不要文字 串和 12 个默认风格（来自 article）
    providers.js           生图接口：候选列表、generations / edits 调用、冷却、测试连接、统计
    jobs.js                任务：建任务扣费、队列、接口切换、失败退费、重启恢复
    images.js              图片文件：原图 + 预览 + 缩略图；参考图转 PNG
    enhance.js             提示词 AI 优化（OpenAI 兼容 /chat/completions）
    wallet.js              积分：通行证钱包 / 本地钱包（开发用）
    pass.js                通行证客户端（单点登录、扣费、退费、赠送）
    auth.js                本站会话
    gallery.js             广场列表、点赞、我的作品
    settings.js styles.js  后台配置、风格
public/                    index.html（创作台）explore.html admin.html + assets/
scripts/import-env.js      从 article 的 env 文件导入生图接口
scripts/backup.js          备份数据库
deploy/flow.yaml           Flow 流水线
```

## 本地开发

```bash
cp .env.example .env            # ADMIN_EMAILS 填你登录用的邮箱
npm install
node scripts/import-env.js ~/.claude/article-gen.env --chat=5:gpt-6.1-sol   # 导入 article 的 5 组生图接口，第 5 组做文本模型
npm run dev                     # http://127.0.0.1:3200
npm test
```

不配 `PASS_URL` 时是本地模式：本机访问可以填邮箱直接登录（新号送 50 积分），积分记在本地库里。

## 上线

1. 通行证后台「应用」→ 接入网站应用：ID `image`，回调 `https://img.haowu.fun/auth/callback`，设新用户赠送；「商品」建积分包。
2. Flow 环境「腾讯云」加变量 `IMAGE_PUBLIC_URL`、`IMAGE_PORT`、`IMAGE_ADMIN_EMAILS`，机密 `IMAGE_PASS_SECRET`；建流水线 `haowu-image`（配置 = 仓库 `deploy/flow.yaml`）。
3. 1Panel 反向代理 `img.haowu.fun` → `127.0.0.1:<IMAGE_PORT>`，`proxy_read_timeout` 放到 300s，`client_max_body_size` 至少 15m（参考图上传上限 12MB）。
4. 首次上线后在后台「生图接口」添加接口（或在容器里跑 `scripts/import-env.js`），「价格与规则」填文本模型。

数据都在 `data/`：`image.sqlite`、`images/`（生成的图）、`uploads/`（参考图，30 天后清理）。发布前只备份数据库，图片目录要靠服务器自己的备份。
