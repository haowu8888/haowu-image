# 显影 · AI 画室（haowu-image）

写一句话出图的网站。生图逻辑源自图文文章流水线（`article/gen/article.py`）。多组 OpenAI 兼容接口轮流出图，失败自动换下一组，有参考图走 `/images/edits`，提示词末尾追加安全提示词。账号和积分走 Haowu 通行证。

Node ≥ 22.13（`node:sqlite`），唯一第三方依赖 `sharp`（生成缩略图、处理参考图）。前端是原生 HTML + JS 模块。

## 功能

| 页面 | 地址 | 说明 |
| --- | --- | --- |
| 创作台 | `/` | 提示词 + AI 优化、参考图（上传 / 粘贴 / 拖入 / 用自己的作品）、风格、画幅、张数、不要文字、公开到广场；支持个人预设、取消生成、批次重试失败图和勾选原图下载 ZIP |
| 广场 | `/explore` | 公开作品瀑布流，最新 / 热门 / 精选 + 风格筛选，点赞、下载、「做同款」（`/?remix=<作品ID>` 填好参数） |
| 后台 | `/admin` | 概览（出图量、成功率、积分消耗、各接口 24 小时成功率和耗时）、生图接口（增删改、排序、测试连接）、风格、价格与规则（价格、限额、画幅尺寸、文本模型、统一生图网关密钥、安全提示词、公告）、作品审核（隐藏 / 精选 / 删除，看每次接口调用记录）、用户（停用、赠送积分） |
| 统一生图网关 | `/v1/images/*` | OpenAI 兼容接口（`POST /v1/images/generations`、`POST /v1/images/edits`、`GET /v1/models`），供 `article` 等内部流水线复用多接口轮换、冷却与 24 小时监控，Bearer Token 鉴权，不扣积分、不写入作品库 |

## 运行流程

1. 用户点「显影」→ `POST /api/generations`：校验 → 每张图建一个任务 → 逐张向通行证扣费（`idemKey = gen:<任务ID>`，重试不会重复扣）→ 进队列。
2. 工作循环按「全站同时生成数」「每人同时生成数」取任务。每张图开始执行时轮换首选接口，文生图和改图分别轮换，改图只使用支持参考图的接口。
   - 在后台「生图接口」添加或编辑接口时，可设置「轮询权重」为正整数，默认值为 1。权重相同时按列表顺序轮换。只有 A、B 两个可用接口且权重为 3 和 1 时，长期分别承担 75% 和 25% 的首选请求。要暂停分配，请停用接口。
   - 接口按权重平滑轮询。同一接口的多个模型轮流作为首选，模型数量不增加接口份额。网关指定已配置的模型时，匹配该模型的接口单独按权重轮询。权重保存在数据库中，服务重启后轮换位置从头开始。
   - 同一张图失败后先换接口，各接口各试一个模型，再轮到下一组模型。冷却中的接口与模型组合排在同一优先级的正常组合之后。每张最多试 `maxAttempts` 次，每次调用记进 `attempts` 表。提交前检查和重试都不推进下一张图的轮次。
3. 出图后存原图 + 预览图（长边 1280 WebP）+ 缩略图（宽 480 WebP），列表只加载缩略图。
4. 出图失败或取消生成时按同一 `idemKey` 退费。扣费中的任务计入待生成额度。批量扣费中途失败时先取消整批，再按原扣费单号补退。服务启动时和之后每 5 分钟检查待处理记录，后台「积分对账」可查看待核对、待退款的任务和最近一次错误。
5. 进程重启时，正在生成的任务重新排队。中断的扣费批次里，已确认扣费和请求已发出但结果未确认的记录转入对账，从未发出扣费请求的占位记录清除。通行证暂时查不到原单时继续保留待核对记录。
6. 前端每 2.5 秒轮询 `POST /api/generations/status`。

最终提示词 = 用户原话 + 风格提示词 + 安全提示词 +（勾了「不要文字」时）NO_TEXT 串，见 `src/features/prompts.js`。

## 草稿、公开范围与封面

- 账号草稿按站点用户 ID 保存在浏览器本地。退出后不再载入该账号的内容。游客草稿仅保存在当前标签页，登录时如与账号草稿冲突，由用户选择是否替换。旧版 `xy-draft` 没有归属信息，保留原数据且不自动载入。
- 每次打开页面和成功提交一批图片后，公开开关均恢复为关闭。用户也能在作品详情中更改可见性。
- 个人预设随账号保存。批次重试仅提交失败的作品，按当前价格确认后生成，新图默认私有。参考图全部过期时，确认后可以按文字生图重试。
- 风格封面优先展示后台指定的公开作品，其次取该风格最近公开的精选作品，最后展示本地预设示例。收回公开或隐藏作品后，新请求不会继续推荐该图。创作台的灵感示例仅在点击时填入描述和风格，不提交任务。
- 游客首页通过 `/api/gallery?sort=home` 一次请求展示精选、近 30 天热门及最新作品。访问站点时所有预设图片均从本站加载。

### 预设示例素材

本地图片位于 `public/assets/covers/`。它们是风格参考，不代表模型的实际出图结果。

- 摄影素材来自 [Unsplash](https://unsplash.com/license)。[狐狸](https://images.unsplash.com/photo-1474511320723-9a56873867b5)用于杂志封面，[猫](https://images.unsplash.com/photo-1514888286974-6c03e2ca1dba)用于摄影，[雾中山谷](https://images.unsplash.com/photo-1470071459604-3b5ec3a7fe05)用于电影剧照，[东京街景](https://images.unsplash.com/photo-1540959733332-eab4deabeeaf)用于霓虹，[地球](https://images.unsplash.com/photo-1446776811953-b23d57bd21aa)用于图文配图。项目内做了裁切、调色或版式设计。
- 大都会艺术博物馆馆藏的公有领域作品 [River Landscape](https://www.metmuseum.org/art/collection/search/42187) 和 [Fishing Boats, Key West](https://www.metmuseum.org/art/collection/search/11120) 分别用于水墨和水彩。
- 电车插画、机器人、扁平水果和几何海报为本项目绘制的示例。

## 目录

```
src/
  server.js / app.js       启动；全部路由（账号、创作、图片、广场、后台）
  config.js                环境变量
  http/server-kit.js       路由、读 body、Cookie、静态文件、安全头
  db/                      连接、事务、迁移（只追加新版本）
  features/
    prompts.js             质量 / 安全 / 不要文字 串和 12 个默认风格（来自 article）
    providers.js           生图接口：接口和模型轮换、generations / edits 调用、冷却、测试连接、统计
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
