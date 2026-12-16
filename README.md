# 微博关注列表定律 (Weibo Follow Law)

[![Chrome Web Store](https://img.shields.io/badge/Chrome%20Web%20Store-立即安装-4285F4?logo=googlechrome&logoColor=white)](https://chromewebstore.google.com/detail/nemndcijehjolmflfidemcckllpgfehm)
[![Manifest V3](https://img.shields.io/badge/Chrome-Manifest%20V3-blue.svg)](https://developer.chrome.com/docs/extensions/mv3/)
[![Permissions](https://img.shields.io/badge/Permissions-storage%20only-brightgreen.svg)](#最小权限与隐私承诺)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

> 一款 **100% 本地运行、零远程服务器、零 `cookies` 权限** 的 Chrome MV3 扩展：基于「关注列表定律」提供按需式微博成分参考提示与本地一键折叠屏蔽降噪，覆盖微博主站（`https://weibo.com`、`https://www.weibo.com`）与搜索结果页（`https://s.weibo.com`）清爽浏览。
>
> **推荐直接从 Chrome 应用商店一键安装**：[**前往 Chrome Web Store 安装「微博关注列表定律」**](https://chromewebstore.google.com/detail/nemndcijehjolmflfidemcckllpgfehm)（支持 Chrome / Edge / Arc / Brave 等 Chromium 浏览器）

---

## 为什么需要本项目？（背景起源）

「关注列表定律」概念源自微博博主 `@tombkeeper` 的长期观察与系统总结（涵盖归纳法与演绎法交互迭代、非对称污染模型、清粉与拉黑降噪等方法论，详见 2026-07-24 发布的合辑原帖：[《关注列表定律合辑》](https://weibo.com/1401527553/Ra8WyguDC)）。本扩展基于该思路，以工程化与统计学去偏方式实现为纯本地运行的浏览器辅助工具。

日常刷微博信息流与转发评论区时，经常会遇到高强度输出同质化情绪内容、令人不适的发言账号；而微博原生的黑名单或屏蔽机制存在一定局限（如他人转发引用、热门评论折叠区等场景仍会露出）。

本扩展遵循「**按需克制、本地隐私、绝不误伤**」的原则：
- **日常零打扰**：默认采用 **手工按需模式**，浏览微博时 **0 自动接口请求**、**0 满屏绿勾**、**0 常驻浮窗**；
- **想查才查，一触即得**：悬停用户名/转发链 `//@用户:`、打开微博官方悬停个人名片浮卡（UserCard）、或点击扩展弹窗扫描当前屏幕，即可在本地快速查看关注倾向分布；
- **主站与搜索页全场景覆盖**：主站信息流、转发链、评论区与官方名片浮卡支持按需查成分与本地折叠隐藏；`v1.6.2` 起同步支持微博搜索结果页（`https://s.weibo.com`）纯手工按需查成分（借已打开的 `weibo.com` / `www.weibo.com` 主站标签页同源代理查询，保持低足迹防风控）。

---

## 功能截图预览

| 主站按需查成分与官方名片/详情浮窗 | 批量排查与本地黑名单管理 | 弹窗控制与偏好规则设置 |
| :---: | :---: | :---: |
| ![主站按需查成分](docs/images/screenshot-1-inline-and-card-1280x800.png) | ![批量排查与屏蔽管理](docs/images/screenshot-2-batch-and-mute-1280x800.png) | ![弹窗与规则设置](docs/images/screenshot-3-popup-and-prefs-1280x800.png) |

---

## 核心工作原理与防误伤机制（v1.6.0 红/黄/灰三层模型）

为了避免“仅仅关注了一两位热门大众或泛媒体博主就被误标”的简单硬匹配问题，同时克服高关注账号命中多个高纯度核心特征被冲淡的漏检问题，扩展在本地内置了 **红/黄/灰三层源头分层、9 大细分板块、分层饱和阻尼与客观计分引擎**（当前内置 **111 组特征实体 / 120 个锚定 UID**，源码见 [`shared/radar_engine.js`](shared/radar_engine.js)）：

1. **红 / 黄 / 灰三色信号分层（单人或纯灰灯永不误伤）**
   - **🔴 红灯核心（T1 · 47 项）**：纯路人命中极低的核心强锚点源头（权重区间 `0.96 ~ 1.15`），**全额计分且完全免疫总关注数稀释**；
   - **🟡 黄灯中坚（T2 · 31 项）**：高区分度老牌大V与垂直中坚源头（权重区间 `0.67 ~ 0.96`），采用温和对数饱和（$c_2 = 2.8$）与轻度总关注数阻尼（$\alpha_2 = 0.10$）；
   - **⚪ 灰灯伴生（T3 · 33 项）**：破圈泛媒体、千万粉跨界或停更老牌源（权重区间 `0.26 ~ 0.38`），采用强饱和封顶（$c_3 = 0.80$）与强总关注数阻尼（$\alpha_3 = 0.35$）；
   - **标准档预警阈值**：**轻度提醒 `2.85` 分**、**高度匹配 `4.50` 分**。单个最高权重 `1.15` 远低于预警线；同时**专一性门禁**强制约束：**纯灰灯或未达跨 3 板块 4 项矩阵的零散黄灯，永不触发黄/红预警**（纯灰灯命中默认仅以柔和灰色标识弱化展示，详情浮窗默认折叠收起）。
2. **9 大细分板块与分层饱和**
   - 按博主实证定位细分为 9 个互不重叠的板块：`国内时政与舆论 (22)`、`国际地缘与外交 (20)`、`社会热点与民生 (16)`、`海外观察与人文 (13)`、`军事防务与航天 (12)`、`宏观财经与产业 (10)`、`历史文史与影视 (8)`、`法治政经与调查 (6)`、`游戏电竞与二次元 (4)`；
   - 彻底剔除与倾向判断无关的短线炒股资讯号噪音，同板块多命中使用阶梯递减乘数，防止单一领域共线性被线性放大。
3. **多重防误扰豁免与全员客观计分**
   - **当前登录账号本人豁免**：本人主页与本人卡片默认免预警（同时提供「模拟访客自测」按钮，方便用户自查真实访客视角得分，且不污染本地缓存）；
   - **已关注 / 互关账号豁免**：默认对您主动关注的博主免予打标；
   - **官方蓝V机构号豁免**：媒体、政务、机构蓝V认证号默认跳过；
   - **全员客观计分（`sharedExempt = false`）**：取消共同关注特征免计分，任何命中的红/黄/灰特征均严格按同一客观尺度计分；若登录用户本人也关注该特征源，界面仅标注「您也关注」供透明参考。

> **完整数学模型与独立盲测报告**：想了解 `N=1,057` 公开脱敏样本抽样框架、双源校准与红/黄/灰三层公式推导，以及独立 Hold-out（`N=420`）盲测指标，请参阅 [**特征名单与权重计算方法论 (`docs/METHODOLOGY.md`)**](docs/METHODOLOGY.md)；配套零依赖参考脚本见 [**`scripts/calc_weights.py`**](scripts/calc_weights.py)（可直接运行 `python3 scripts/calc_weights.py --demo`）。

---

## 最小权限与隐私承诺

本扩展严格坚持 **100% 本地运行 + 最小权限原则**：

| 申请项 | 实际内容 | 说明 |
| --- | --- | --- |
| `permissions` | `["storage"]` | **仅申请 `storage` 单一权限**；**彻底移除 `cookies` 权限**，不调用任何 `chrome.cookies` 接口 |
| `host_permissions` | `https://weibo.com/*`、`https://www.weibo.com/*`、`https://s.weibo.com/*` | 仅限微博主站（含 `www.` 子域）与搜索子域三项官方域名；仅在用户主动点击查成分、批量扫描或屏蔽操作时触发主站同源请求（搜索页仅点击「查成分」时才请求） |
| 接口降痕与低足迹策略（`v1.6.1` / `v1.6.2`） | `/ajax/user/popcard/get` + 被动缓存复用 + 搜索页纯手工按需 | 彻底移除主动 `/ajax/profile/info` 主页信息请求；搜索页关闭自动扫描与悬停自动查，单页串行温和节流，遇 418 立即熔断冷却 |
| 数据存储 | `chrome.storage.local` + `IndexedDB` | 个人偏好、本地屏蔽列表与 7 天临时查重缓存全部存储在本地浏览器，卸载即彻底清除 |
| 远程服务器 / SDK | **无** | 零后端服务器、零统计埋点、零广告或追踪脚本 |

详细中英文隐私条款请见：[**PRIVACY.md**](PRIVACY.md) ｜ 安全策略见：[**SECURITY.md**](SECURITY.md)。

---

## 安装方式

### 方式一：Chrome 应用商店一键安装（推荐）

普通用户直接从官方商店安装，后续版本会自动更新：

- **Chrome 应用商店地址**：[https://chromewebstore.google.com/detail/nemndcijehjolmflfidemcckllpgfehm](https://chromewebstore.google.com/detail/nemndcijehjolmflfidemcckllpgfehm)
- 兼容 Google Chrome、Microsoft Edge、Arc、Brave 等主流 Chromium 内核浏览器。

### 方式二：本地安装与源码运行（开发者模式）

1. 克隆本仓库或从 Releases 下载源码包：
   ```bash
   git clone https://github.com/valid-studio/weibo-follow-law.git
   ```
2. 在 Chrome 浏览器地址栏打开 `chrome://extensions/`。
3. 开启右上角 **开发者模式（Developer mode）**。
4. 点击 **加载已解压的扩展程序（Load unpacked）**，直接选择仓库根目录（即包含 `manifest.json` 的目录）。
5. 打开或刷新 `https://weibo.com`、`https://www.weibo.com`（及 `https://s.weibo.com` 搜索页）即可使用（工具栏图标永久保持零角标，不打扰日常浏览）。

---

## 常见问题 FAQ

**Q1：为什么打开微博后什么反应都没有？是不是没生效？**
- 自 `v1.5.0` 起默认采用 **「手动按需」模式**（零自动后台请求）。只需将鼠标悬停在微博昵称、`//@用户:` 转发链上（会出现轻巧的「查成分」按钮），或鼠标移到用户头像/昵称弹出微博官方名片浮卡（底部操作栏旁会出现「查成分」按钮），或点击浏览器右上角插件图标选择 **「扫描当前页可见用户」** 即可立即使用。

**Q2：为什么看自己的主页显示「本人免预警」，怎么测自己的真实得分？**
- 系统默认对当前登录账号免除预警。在本人主页横幅或本人名片浮窗内，点击 **「模拟访客自测（查看真实得分）」**，即可在不写入缓存、不隐藏拉黑按钮的前提下查看其他访客视角下的真实命中结果。

**Q3：遇到“对方设置了仅关注可见 / 隐藏关注列表”怎么办？**
- 微博官方支持用户将关注列表设为仅自己或关注者可见，扩展尊重平台官方隐私限制，绝不绕过或爬取受限隐私接口，会在浮窗中明确提示“对方已隐藏关注列表”。

**Q4：如何反馈误判或自定义排除/屏蔽规则？**
- 可在插件「管理与批量排查 → 偏好与规则」标签页随时调整敏感度档位（宽松 / 标准 / 严格）、9 大细粒度领域开关、红/黄/灰层级过滤、自定义跳过白名单与本地屏蔽名单导入导出；也欢迎通过 [GitHub Issues](https://github.com/valid-studio/weibo-follow-law/issues) 提交改进建议。

---

## 开源许可

本项目基于 [MIT License](LICENSE) 开源。
