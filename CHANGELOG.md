# Changelog

## [1.6.4] - 2026-12-29
### Scan Depth & Migration
- **全模式默认拉满 10 页（微博接口上限，约前 200 位关注）**：`shared/radar_engine.js` 中的 `SENSITIVITY_PRESETS`（`loose` / `standard` / `strict`）及 `defaultState().followScanMaxPages` 统一设为 `10`；同步更新 `background.js`、`dashboard.js` 的默认回退值及 `dashboard.html` 高级设置下拉文案（明确标注 10 页为默认与接口上限）。
- **老用户设置平滑迁移**：新增 `SCAN_DEPTH_VERSION = 2`，`normalizeState()` 在老版本状态（未携带 `scanDepthVersion >= 2`）下自动将旧默认 `7` 页 / `9` 页平滑升级至 `10` 页，并由 `background.js` 在首次 `getState()` 时持久化回写；老用户自定义页数（如 5/6/8 页）以及升级后在高级设置中的手动调整均完整保留。
- **兼容性**：保持 `ALGO_VERSION = "1.6.0"`、111 特征红/黄/灰三层架构、高分用户 `fast_high` 提前收敛及既有本地 IndexedDB 缓存 100% 兼容。


## [1.6.3] - 2026-12-16
### Domain Compatibility & Same-Origin Proxy
- **放行 `https://www.weibo.com/*` 主机权限与内容脚本注入**：`manifest.json` 的 `host_permissions` 及两组 `content_scripts.matches` 同步新增 `https://www.weibo.com/*`（权限仍仅 `storage`），修复访问带 `www.` 前缀的微博主站时扩展无法注入、弹窗提示未在微博网页版的问题。
- **同源 `/ajax/*` 请求重写与主站标签页代理对齐**：
  - `main_bridge_weibo.js` 新增 `isMainSiteOrigin()` 与 `getSameOriginConfigUrl()`，在 `www.weibo.com` 标签页内自动将 `/ajax/*` 代理请求及 `get_config` 探针重写为当前页 `window.location.origin`（`https://www.weibo.com/ajax/...`），避免跨子域 CORS 拦截；
  - `background.js` 将 `https://www.weibo.com/*` 纳入 `WEIBO_TAB_URL_PATTERNS`、`MAIN_SITE_TAB_URL_PATTERNS`、`isMainSiteWeiboUrl`、`isWeiboProxyUrl` 与 `rankWeiboTab`（与 `weibo.com` 同级主站优先），既支持在 `www.weibo.com` 独立浏览查询，也支持 `s.weibo.com` 搜索页借已打开的 `www.weibo.com` 标签页代理查询；
  - `content_weibo.js` 与 `main_bridge_weibo.js` 同步补齐 `www.weibo.com/<uid>` 数字主页链接正则识别，`popup.html` / `popup.js` 更新版本号与支持域名提示文案。
- **兼容性**：算法核保持 `ALGO_VERSION = "1.6.0"` 与 111 特征不变，本地缓存与配置 100% 兼容。


## [1.6.2] - 2026-12-15
### Search Page Support
- **放行微博搜索子域 `https://s.weibo.com/*`**：`manifest.json` 的主机权限与两组内容脚本匹配同步新增搜索子域（权限仍仅 `storage`）；后台 `/ajax/*` 请求统一通过已打开的 `weibo.com` 主站标签页同源代理（避免搜索页跨域触发 CORS / teapot），若尚未打开主站标签页则直接给出清晰提示，不发起注定失败的跨域或 Service Worker 裸请求。
- **搜索结果卡片与转发框锚点适配**：悬停用户名、头像、行内 `@` 提及、引用转发框（`.card-comment`）与转发链均可准确识别对应账号并出现「查成分」，兼容 `/u/<uid>`、`usercard`、`/n/<昵称>` 与严格单段的 `weibo.com/<uid>` 主页链接，搜索卡片及转发框作者同时登记到本地缓存徽章体系。
- **计分零改动**：算法核保持 `ALGO_VERSION = "1.6.0"` 与 111 特征完全不变，主站原有路径回归无破坏。

### Low Footprint on s.weibo.com
- **纯手工按需**：搜索页仅在点击「查成分」时发请求；视口自动扫描、悬停自动查（`hoverAutoCheck`）、弹窗一键扫描、加载预热账号探测与被动桥接取配置在该页全部关闸，打开/滚动/悬停零外发查询请求。
- **最轻链路与节流**：优先复用页面提示与本地缓存，缺失时串行调用 `popcard/get` 与 `friendships/friends`，分页单页步进并保持温和冷却，跳过关注列表软同步，同时放宽串行全量查询超时上限（45s）。
- **418 即停**：返回 418 等限流状态时立即走全局熔断冷却并如实提示等待恢复，不自动重试轰炸。

## [1.6.1] - 2026-12-10
### Privacy & Networking
- **彻底移除全部主动 `/ajax/profile/info` 调用**：将后台 `resolveProfile`（含按 UID / 按 `screen_name` 查询）与 `detectAccount` 昵称兜底逻辑统一迁移至更轻量的微博悬停名片接口 `/ajax/user/popcard/get`（支持 `?id=` 与 `?screen_name=`），避免主动请求用户主页信息接口带来的访问留痕风险。
- **完整解析 `popcard/get` 字段与边界修复**：新增通用数值与单位解析逻辑，完整支持 `idstr`、`screen_name`、`verified_type`、`following`、`follow_me` 及带「万/亿/千/百/k/w/M/B」单位的 `friends_count_str` / `followers_count_str`；修复页面 `profileHint` 未提供 `friendsCount` 时错误命中零关注分支的边界缺陷。
- **最轻请求链路与被动缓存复用**：当页面已提供完整 `profileHint`（含 `viewerFollowing` 与 `verifiedType`）时维持仅请求 `/ajax/friendships/friends` 的最轻链路；在 `main_bridge_weibo.js` 中补强对 `/ajax/user/popcard/get`（含页面原生请求与页内代理请求）的被动监听、`uidToMeta`/`nameToUid` 缓存回填及同页链接 `data-wbr-*` 属性同步；批量互动排查同步复用已有用户元数据作为 `profileHint`。

### Compatibility
- 保持 `v1.6.0` 算法核心（`ALGO_VERSION = "1.6.0"`、111 特征红/黄/灰三层架构、9 大板块与全员客观计分）完全不变，现有本地配置与 IndexedDB 缓存 100% 兼容。

## [1.6.0] - 2026-12-02
### Changed & Improved
- **红/黄/灰三层源头分层架构（111 特征实体 / 120 锚定 UID）**：基于 `N=1,057` 公开脱敏样本（60% Train/CV 拟合 + 40% 独立 Hold-out 盲测 `N=420`）重构特征分层，替代旧版两层扁平打分：
  - **🔴 红灯核心（T1 · 47 项，`0.96 ~ 1.15`）**：纯路人命中极低的核心强锚点，全额计分且完全免疫关注数稀释；
  - **🟡 黄灯中坚（T2 · 31 项，`0.67 ~ 0.96`）**：高区分度老牌大V与垂直中坚，施加对数饱和（$c_2=2.8$）与轻度关注数阻尼（$\alpha_2=0.10$）；
  - **⚪ 灰灯伴生（T3 · 33 项，`0.26 ~ 0.38`）**：破圈泛媒体/高粉跨界/停更老牌源，强封顶（$c_3=0.80$）与强阻尼（$\alpha_3=0.35$），受专一性门禁保护，**单凭灰灯永不触发预警**；
  - 彻底剔除 8 个短线炒股资讯号噪音，完成关联小号归并与 `24` 项公共/平台基线排除校准。
- **9 大细分内容板块重构**：将旧版 6 大类精细拆分为 `国内时政与舆论 (22)`、`国际地缘与外交 (20)`、`社会热点与民生 (16)`、`海外观察与人文 (13)`、`军事防务与航天 (12)`、`宏观财经与产业 (10)`、`历史文史与影视 (8)`、`法治政经与调查 (6)`、`游戏电竞与二次元 (4)`。
- **全员客观计分（`sharedExempt = false`）**：取消共同关注特征免计分，所有命中特征均按统一客观尺度计分，`sharedWithViewer` 仅作界面「您也关注」参考标注；仍保留本人、官方蓝V机构号及已关注博主的交互防误扰豁免。
- **三档灵敏度重新校准与无损迁移（`MODEL_SCHEMA_VERSION = 4`, `DB_VERSION = 4`）**：标准档调整为 `2.85 / 4.50`（宽松 `3.25 / 5.00`，严格 `2.50 / 4.00`）；自动将 `v1.5.x` 用户的旧版 6 大类开关、灵敏度档位、自定义特征与禁用特征无损迁移至 `v1.6.0`，并隔离清理旧版指数缓存。

### UI & UX
- **三色信号展示与纯灰灯默认弱化折叠**：弹窗、设置页（`3×3` 九大板块开关 + 红/黄/灰层级过滤）、微博名片浮卡、转发链与评论区全面支持红/黄/灰三色标识与 9 类板块统计；仅命中灰灯时仅显示柔和灰色参考标识（`灰 N` / `灰灯参考`），详情浮窗中的灰灯列表默认折叠收起。

## [1.5.6] - 2026-11-24
### Fixed
- **官方名片浮卡（UserCard）粉丝数误判修复**：升级 `isPureNumericBadgeText`、`isStatOrCertText` 与 `isStatOrFollowCountLink` 过滤规则，全面拦截 `823.3万`、`1.2亿`、`5406`、`10w+`、`1.5K` 等带单位粉丝/关注统计数字及 `微博认证：` 副标题；加固浮卡顶部昵称识别（兼容非 `<a>` 标签与混淆类名）、头像/主页 `uid` 兜底提取与 `lastUserCardTrigger` 上下文一致性校验，并消除卡片弹出瞬间的 0ms 悬停竞态。
- **转发链与评论区 `@用户名` 悬停防抢夺及安全走廊优化**：为行内 `查成分` 按钮（`.wbr-hover-inline-mention`）建立源锚点与按钮联合包围盒安全走廊及 `::before` 透明热区桥接，在经过父容器空白间隙或粉丝牌时禁止外层 Feed/转发框/评论行抢夺瞬移走当前按钮；将离开容错延迟从 `80ms` 放宽至 `240ms`，同时确保悬停至明确新用户链接时立即切换无粘滞。
- **保持算法与缓存兼容**：沿用 `ALGO_VERSION = "1.5.5"`，升级后保留既有本地检测缓存无需重算。

## [1.5.5] - 2026-11-24
### Changed & Improved
- **特征库实证重算升级（72 → 85 特征 / 93 锚定 UID）**：基于最新脱敏双样本对比数据（含跨多领域自然路人对照组）完成精细重算，补齐关联小号归并与高纯度代表特征，剔除 4 个跨界大众噪音号，保留既有老特征 ID 兼容；单博主权重区间收敛至 `0.15 ~ 1.28`。
- **非对称高关注阻尼（忠实原著非对称污染模型）**：将总关注数对数阻尼 `denom` 收敛为**仅衰减泛话题与炒股层**（`score = coreSum + panEffective / denom`），不再稀释高纯度核心锚点（`weight ≥ 0.85`），显著提升高关注（`≥1000`）目标样本检出率的同时保持纯净正常路人零误报。
- **共同关注分层豁免与严格同圈开关**：泛话题（`weight < 0.85`）与短线股评继续默认执行共同关注免计分（标灰「共同免计」）；高纯度核心锚点默认保留计分并醒目标注「您也关注」，同时在设置页新增「严格同圈豁免（`strictSharedExemption`）」可选开关供一键切换。
- **算法缓存版本隔离**：`ALGO_VERSION` 升级至 `1.5.5`，旧版 `1.3.0 ~ 1.5.4` 本地缓存自动失效重算，避免展示陈旧评分。

### Fixed & UI
- **查全量深度与访客自测修复**：修复浅层扫描档位下点击「查全量」未拉满接口 10 页（约 200 位）上限的问题，并补齐早停路径中的 `simulateVisitor` 透传。
- **全站统一内联 SVG 线条图标与深色模式适配**：移除跨平台风格不一的彩色 Emoji，改为安全无 XSS（`createElementNS`）的 12~14px 内联 SVG 线条图标；补全微博深色模式下名片按钮、工具条与核心标签样式，优化管理面板输入区排版与严谨文案表述。

## [1.5.4] - 2026-11-24
### Changed & Removed
- **权限与功能进一步收敛**：移除网页群聊（`api.weibo.com/chat` / `api.weibo.com/webim/*`）相关功能、注入脚本（`main_bridge_chat.js`、`content_chat.js`）及域名权限，将 `host_permissions` 收敛为单一微博主站域名 `["https://weibo.com/*"]`。
- **界面与配置精简**：移除 Popup 弹窗中的群聊同步折叠开关及残余聊天样式，保持旧版导出配置导入时的静默向后兼容。
- **理论溯源与文档完善**：在 `README.md` 与 `docs/METHODOLOGY.md` 补充「关注列表定律」理论出处说明与 `@tombkeeper` 原博合辑链接（`https://weibo.com/1401527553/Ra8WyguDC`），同步更新 `PRIVACY.md` 与 `SECURITY.md`。

## [1.5.3] - 2026-11-24
### Changed & Security
- **最小权限减敏**：从 `manifest.json` 彻底移除 `cookies` 权限，仅保留单一 `["storage"]` 权限；将 `XSRF-TOKEN` 与登录账号 UID 识别平滑迁移至页面 `MAIN` 世界上下文及微博同源接口。
- **补充开源元数据**：`manifest.json` 新增 `homepage_url` 指向公开开源仓库；补齐开源文档 `README.md`、`PRIVACY.md`、`SECURITY.md`、`LICENSE` 与 `CHANGELOG.md`。
- **极简 UI 与规则入口**：结果浮窗保持纯正工具态（标题 + `?` 规则入口 → 结论 → 数据 → 芯片 → 操作栏），移除冗余说教提示框；精简 Popup 弹窗文案与设置页折叠说明。

### Added
- **微博官方名片浮卡（UserCard Popover）内嵌按需查成分按钮**：悬停弹出微博官方个人名片浮卡时，在操作栏下方安全注入轻量 `🔍 查成分` / 命中徽章按钮，保持零自动请求，且与行内 `@` 转发链悬停逻辑和平共存不叠加。

## [1.5.2] - 2026-11-24
### Added & Fixed
- **转发链 `//@用户:` 按需查成分入口与转发列表扫描**：支持在长转发链中精确定位任意 `@用户` 悬停查成分，并支持详情页「转发」Tab 一键扫描可见转发者。
- **本人「模拟访客自测」模式**：允许当前登录账号在不写入本地缓存且隐藏拉黑按钮的前提下查看访客视角真实得分。
- **全链路抗卡死与超时兜底**：补齐标签页探测、`AbortController` 网络超时、IndexedDB 降级内存兜底及无 UID 起步昵称进度匹配回填。

## [1.5.1] - 2026-11-22
### Fixed
- **SPA 路由切页防串人**：Hook SPA 路由变化清理跨页残留用户状态，强化个人主页横幅校验与 `?custom=` 域名解析兜底。

## [1.5.0] - 2026-11-21
### Changed
- **全链路零自动打扰重构**：默认切换为手工按需模式（`autoScanViewport: false`、`showCleanCheckmark: false`），实现日常浏览零自动接口请求、零预注入按钮、零常驻浮窗；新增全局单实例悬停检测按钮与瞬态扫描进度条。

## [1.4.0] - 2026-11-18
### Added
- 全面提速：单用户串行限流、可见区域优先调度、首屏进度气泡与分阶段缓存机制。

## [1.3.0] - 2026-11-17
### Added
- 引入去热门权重校准、单领域饱和封顶、共同关注免计分、宽松/标准/严格三档敏感度与 6 大话题领域开关。

## [1.0.0] - 2026-11-15
### Added
- 初始版本发布：支持微博主站（`weibo.com`）与网页群聊（`api.weibo.com/chat`）本地屏蔽折叠、黑名单同步与关注列表定律辅助评估。
