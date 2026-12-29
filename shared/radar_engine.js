/**
 * Weibo Follow Law Core Engine (shared/radar_engine.js)
 * - 9-category empirical feature matrix (111 sources across Red/Yellow/Gray 3 tiers) + UID/alias matching
 * - Real-world passerby baseline calibration, log saturation & asymmetric friendsCount damping
 * - Objective scoring across all matched features (sharedWithViewer is UI-only)
 * - Local mutedUsers matching (UID-first + screenName fallback)
 * - IndexedDB cache wrapper (wbr_radar_cache_db) with configurable TTL
 * - JSON import/export helpers
 * Zero external dependencies, 100% MV3 CSP compliant.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
  root.WBRRadar = api;
})(typeof globalThis !== "undefined" ? globalThis : self, function () {
  "use strict";

  const STORAGE_KEY = "wbr_state";
  const DB_NAME = "wbr_radar_cache_db";
  const DB_VERSION = 4;
  const DB_STORE = "radar_results";
  const ALGO_VERSION = "1.6.0";
  const COMPATIBLE_ALGO_VERSIONS = new Set(["1.6.0"]);
  const MODEL_SCHEMA_VERSION = 4;
  const UX_MODE_VERSION = 2;
  const SCAN_DEPTH_VERSION = 2;

  const CATEGORY_META = {
    hard_politics: { id: "hard_politics", label: "国内时政与舆论", shortLabel: "国内时政", color: "#dc2626" },
    geopolitics: { id: "geopolitics", label: "国际地缘与外交", shortLabel: "地缘外交", color: "#d97706" },
    military: { id: "military", label: "军事防务与航天", shortLabel: "军武航天", color: "#4d7c0f" },
    macro_tech_econ: { id: "macro_tech_econ", label: "宏观财经与产业", shortLabel: "财经产业", color: "#2563eb" },
    law_civic: { id: "law_civic", label: "法治政经与调查", shortLabel: "法治调查", color: "#0891b2" },
    history_culture: { id: "history_culture", label: "历史文史与影视", shortLabel: "文史影视", color: "#78716c" },
    overseas_life: { id: "overseas_life", label: "海外观察与人文", shortLabel: "海外观察", color: "#7c3aed" },
    social_commentary: { id: "social_commentary", label: "社会热点与民生", shortLabel: "社会热点", color: "#db2777" },
    acg_game: { id: "acg_game", label: "游戏电竞与二次元", shortLabel: "游戏ACG", color: "#4f46e5" }
  };

  const LEGACY_CATEGORY_MAP = {
    politics: ["hard_politics", "geopolitics", "law_civic", "history_culture"],
    social: ["social_commentary"],
    tech_acg: ["macro_tech_econ", "acg_game"],
    military: ["military"],
    overseas: ["overseas_life"],
    stock: []
  };

  const CUSTOM_FEATURE_FALLBACK_MAP = {
    politics: "hard_politics",
    social: "social_commentary",
    tech_acg: "macro_tech_econ",
    military: "military",
    overseas: "overseas_life",
    stock: "macro_tech_econ"
  };

  const SIGNAL_TIER_META = {
    T1: {
      tier: "T1",
      signalColor: "red",
      badgeLabel: "红灯核心",
      shortLabel: "红灯",
      desc: "纯路人命中极低的核心强锚点源头，全额计分且免疫关注数稀释",
      withinCategoryMultipliers: [1.0, 1.0, 0.85, 0.7],
      dampedByFriendsCount: false
    },
    T2: {
      tier: "T2",
      signalColor: "yellow",
      badgeLabel: "黄灯中坚",
      shortLabel: "黄灯",
      desc: "高区分度老牌大V与垂直中坚源头，采用温和对数饱和与轻度关注数阻尼",
      withinCategoryMultipliers: [1.0, 0.88, 0.72, 0.58],
      saturationC: 2.8,
      friendsDampingAlpha: 0.1,
      dampedByFriendsCount: true
    },
    T3: {
      tier: "T3",
      signalColor: "gray",
      badgeLabel: "灰灯伴生",
      shortLabel: "灰灯",
      desc: "破圈泛媒体/高粉跨界/停更老牌源（含司马南、观察者网、玉渊谭天、食贫道、金灿荣教授等），按真实 LLR 赋低权并强封顶，单凭灰灯永不触发预警",
      withinCategoryMultipliers: [1.0, 0.7, 0.5],
      saturationC: 0.8,
      friendsDampingAlpha: 0.35,
      dampedByFriendsCount: true
    }
  };

  const SENSITIVITY_PRESETS = {
    loose: {
      id: "loose",
      label: "宽松",
      desc: "极低打扰，仅提示高纯度多圈层共现",
      warnThreshold: 3.25,
      highThreshold: 5.0,
      followScanMaxPages: 10
    },
    standard: {
      id: "standard",
      label: "标准",
      desc: "推荐平衡（1,057 样本红黄灰三层最优分界）",
      warnThreshold: 2.85,
      highThreshold: 4.5,
      followScanMaxPages: 10
    },
    strict: {
      id: "strict",
      label: "严格",
      desc: "广域高敏排查（低阈值更灵敏）",
      warnThreshold: 2.5,
      highThreshold: 4.0,
      followScanMaxPages: 10
    }
  };

  function detectSensitivityPreset(state) {
    const st = normalizeState(state);
    for (const preset of Object.values(SENSITIVITY_PRESETS)) {
      if (
        Math.abs(st.warnThreshold - preset.warnThreshold) < 0.05 &&
        Math.abs(st.highThreshold - preset.highThreshold) < 0.05 &&
        st.followScanMaxPages === preset.followScanMaxPages
      ) {
        return preset.id;
      }
    }
    return "custom";
  }

  function formatCompactCount(n) {
    if (n === null || n === undefined || n === "") return "-";
    const num = Number(n);
    if (!Number.isFinite(num) || num < 0) return "-";
    if (num < 10000) return String(Math.floor(num));
    const wan = (num / 10000).toFixed(1).replace(/\.0$/, "");
    return `${wan}万`;
  }

  function inferSignalTier(weight, rawTier = "", rawColor = "") {
    if (rawTier === "T1" || rawTier === "T2" || rawTier === "T3") {
      return {
        tier: rawTier,
        signalColor: SIGNAL_TIER_META[rawTier].signalColor
      };
    }
    if (rawColor === "red") return { tier: "T1", signalColor: "red" };
    if (rawColor === "yellow") return { tier: "T2", signalColor: "yellow" };
    if (rawColor === "gray") return { tier: "T3", signalColor: "gray" };
    const w = Number(weight) || 1.0;
    if (w >= 0.95) return { tier: "T1", signalColor: "red" };
    if (w >= 0.55) return { tier: "T2", signalColor: "yellow" };
    return { tier: "T3", signalColor: "gray" };
  }

  function makeEntry(id, screenName, uid, category, tierOrWeight = "T1", weightOrAliases = 1.0, aliasesOrAliasUids = [], aliasUidsOrNote = [], noteOpt = "") {
    const hasExplicitTier = typeof tierOrWeight === "string" && (tierOrWeight === "T1" || tierOrWeight === "T2" || tierOrWeight === "T3");
    const rawWeight = hasExplicitTier ? Number(weightOrAliases) : Number(tierOrWeight);
    const weight = Number.isFinite(rawWeight) ? rawWeight : 1.0;
    const { tier, signalColor } = inferSignalTier(weight, hasExplicitTier ? tierOrWeight : "");
    const aliases = hasExplicitTier ? aliasesOrAliasUids : weightOrAliases;
    const aliasUids = hasExplicitTier ? aliasUidsOrNote : aliasesOrAliasUids;
    const note = hasExplicitTier ? noteOpt : aliasUidsOrNote;
    return {
      id,
      screenName,
      uid: String(uid || ""),
      aliases: Array.isArray(aliases) ? aliases : [],
      aliasUids: Array.isArray(aliasUids) ? aliasUids.map(String) : [],
      category,
      tier,
      signalColor,
      weight,
      note: typeof note === "string" ? note : ""
    };
  }

  const DEFAULT_FEATURE_MATRIX = [
    makeEntry("pol_shuyu", "树语treetalk", "7942871901", "overseas_life", "T1", 1.12, [], [], "前NHK中国籍员工，日本社会文化深度批判"),
    makeEntry("pol_2049world", "2049年的世界", "1158166641", "hard_politics", "T1", 1.07, [], [], "国内政治与反公知体制评论"),
    makeEntry("pol_daiyuxiao", "戴雨潇Dai", "1686096655", "hard_politics", "T1", 1.10, [], [], "在野御史、涉台与国内时政评论（关联小号 左右逢源戴南山）"),
    makeEntry("pol_creamy", "Creamy蕉", "7690478167", "hard_politics", "T1", 0.99, [], [], "时事舆论博主，“殖人”词源作者"),
    makeEntry("pol_zhiyaojun", "止谣君", "1837234894", "hard_politics", "T1", 1.05, [], [], "反启蒙舆论辟谣与政法对比评论"),
    makeEntry("pol_leige", "正直的磊哥", "1771474495", "hard_politics", "T1", 1.10, [], [], "强立场时政评论与舆论反击"),
    makeEntry("pol_shuita", "水獭一般编-阿怡", "6285204404", "hard_politics", "T1", 1.06, [], [], "观察者网编辑，政治文化与军武装备"),
    makeEntry("pol_fanyongpeng", "范勇鹏-", "7508191062", "geopolitics", "T2", 0.78, [], [], "复旦大学教授，中美制度与国际政治比较"),
    makeEntry("pol_faguopiao", "法国漂", "2323101850", "overseas_life", "T1", 1.03, [], [], "法国生活收入译制与欧美社会观察"),
    makeEntry("pol_huaitudou", "一个坏土豆", "7384186077", "hard_politics", "T1", 1.04, [], [], "国内时政舆论主力长文博主"),
    makeEntry("pol_gaozhikai", "高志凯频道", "7795630224", "geopolitics", "T2", 0.72, [], [], "国际问题学者，大国博弈与全球治理"),
    makeEntry("pol_wuxin", "无心简影", "5564927603", "hard_politics", "T1", 1.04, [], [], "时事视频与涉外舆论反击"),
    makeEntry("pol_pingyuan", "平原公子赵胜", "1564834725", "hard_politics", "T1", 1.15, [], [], "国内时政与热点话题评论大V"),
    makeEntry("pol_xiangligang", "飞象网项立刚", "1481944214", "macro_tech_econ", "T2", 0.89, [], [], "通信产业、华为硬件与AI算力基建"),
    makeEntry("pol_nanya", "南亚研究通讯", "5528109788", "geopolitics", "T1", 1.04, [], [], "南亚与印度地缘政经专业观察"),
    makeEntry("pol_xiping", "西平郡御史", "1863031164", "history_culture", "T1", 1.03, [], [], "历史科普博主（另一半历史超话主持）"),
    makeEntry("pol_jinxue", "金靴RedBoy", "7255302319", "hard_politics", "T2", 0.71, [], [], "强立场长篇政论与历史/体育时评"),
    makeEntry("pol_zhaozheng", "赵铮-同志", "5365769881", "hard_politics", "T1", 0.99, [], [], "左翼政治博主、理论键政手"),
    makeEntry("pol_boston", "波士顿圆脸", "3903189121", "geopolitics", "T2", 0.71, [], [], "美洲政治与国际时政访谈视频博主"),
    makeEntry("pol_chaitai", "拆台CT", "6059492811", "law_civic", "T2", 0.80, [], [], "司法热案（王双欢案等）与公共舆情事件拆解"),
    makeEntry("pol_lijianqiu", "李建秋的世界", "1687813073", "geopolitics", "T2", 0.94, ["李建秋的窝窝"], ["7991337010"], "欧洲与西方地缘政经观察（含小号 李建秋的窝窝）"),
    makeEntry("pol_baorong", "包容万物恒河水", "1671109627", "geopolitics", "T2", 0.86, [], [], "开源情报搬运与国际地缘政经分析"),
    makeEntry("pol_xudezhi", "徐德智不在UN", "1830834613", "geopolitics", "T2", 0.80, [], [], "驻联合国记者，多边外交与国际新闻"),
    makeEntry("pol_diba", "帝吧官微", "7010131150", "hard_politics", "T2", 0.67, [], [], "爱国舆论阵地与涉台涉日反击大号"),
    makeEntry("pol_huanxiangkuang", "幻想狂劉先生", "2155926845", "history_culture", "T2", 0.79, [], [], "历史博主，历史小说《兵者不祥》《甲申前夜》作者"),
    makeEntry("pol_lukewen", "卢克文", "1875293522", "geopolitics", "T3", 0.38, [], [], "国际地缘与区域政经长文（灰灯泛破圈大V）"),
    makeEntry("pol_zhangbeihai", "胜利主义章北海", "2281157913", "social_commentary", "T2", 0.83, [], [], "乒乓体育饭圈、数码物价与民生短评"),
    makeEntry("pol_ziwuxiashi", "子午侠士", "5067914848", "hard_politics", "T1", 0.98, [], [], "国内时政评论与社会热点舆论辨析"),
    makeEntry("pol_jincanrong", "金灿荣教授", "7264589101", "geopolitics", "T3", 0.32, [], [], "著名国际问题专家（灰灯泛破圈大V）"),
    makeEntry("pol_shenyi", "沈逸", "1157864602", "geopolitics", "T2", 0.74, [], [], "复旦国政系教授，大国关系与网络空间治理"),
    makeEntry("pol_nanguiguyi", "南归孤夷", "7782884695", "geopolitics", "T2", 0.81, [], [], "涉台与海外国际资讯评论"),
    makeEntry("pol_xuji", "徐记观察", "1895859130", "hard_politics", "T2", 0.76, [], [], "建政舆论观察兼评足坛与影视行业"),
    makeEntry("pol_yuyuan", "玉渊谭天", "7040797671", "geopolitics", "T3", 0.32, [], [], "资深政经外交与经贸博弈解读（灰灯泛媒体）"),
    makeEntry("pol_tuzhuxi", "兔主席", "1221171697", "macro_tech_econ", "T3", 0.34, [], [], "投行视角宏观政经、救市政策与中美半导体博弈"),
    makeEntry("pol_taiwanshashi", "台湾傻事", "5721376081", "hard_politics", "T3", 0.32, [], [], "台湾政治新闻与岛内舆论搬运"),
    makeEntry("pol_wangxiao", "王骁Albert", "5649624264", "geopolitics", "T3", 0.35, [], [], "国际地缘与历史政经长视频主讲"),
    makeEntry("pol_shipindao", "食贫道", "6420726021", "overseas_life", "T3", 0.33, [], [], "全球人文美食纪录片VLOG（灰灯泛破圈博主）"),
    makeEntry("pol_guyan", "孤烟暮蝉", "2150758415", "hard_politics", "T3", 0.34, [], [], "老牌国内爱国时政大V"),
    makeEntry("pol_simanan", "司马南", "1263406744", "hard_politics", "T3", 0.26, [], [], "老牌国内时政舆论大V"),
    makeEntry("pol_guancha", "观察者网", "1887344341", "geopolitics", "T3", 0.33, ["观察者网出行中心"], ["6060307497"], "综合政经与时事官媒（含关联号 观察者网出行中心，灰灯泛媒体）"),
    makeEntry("pol_sputnik", "俄罗斯卫星通讯社", "2181597154", "geopolitics", "T3", 0.37, [], [], "俄方国际新闻专线官媒（灰灯泛媒体）"),
    makeEntry("pol_diguaxiong", "地瓜熊老六", "3939426052", "hard_politics", "T3", 0.34, [], [], "时政漫画家与舆论吐槽大V"),
    makeEntry("pol_simapingbang", "司马平邦", "1400887105", "hard_politics", "T3", 0.35, [], [], "老牌时政评论人兼影视评论"),
    makeEntry("soc_caozijian", "曹子建同学2000", "2290414064", "social_commentary", "T1", 1.08, [], [], "生活段子、方言文化与日常医疗杂谈"),
    makeEntry("soc_ximen", "西门大妈", "6154203482", "social_commentary", "T2", 0.96, ["西门大妈没走丢", "西城大娘"], ["7755237035", "3626282805"], "情感生活随笔与社会民生吐槽（含小号 西门大妈没走丢 / 西城大娘）"),
    makeEntry("soc_tutou", "兔头学姐张铁根", "6994770449", "social_commentary", "T1", 0.97, [], [], "社会议题、影视消费与两性争论吐槽"),
    makeEntry("soc_chenlan", "作家陈岚", "1463707815", "social_commentary", "T1", 1.01, [], [], "两性婚姻伦理与社会热点评论"),
    makeEntry("soc_naiba", "奶霸知道", "1004853823", "social_commentary", "T3", 0.38, ["是奶霸"], ["5646157925"], "社会热点吃瓜、反NGO与日常杂谈（含小号 是奶霸）"),
    makeEntry("soc_lushihan", "卢诗翰", "3276099007", "macro_tech_econ", "T3", 0.35, [], [], "互联网AI产品、具身机器人与微短剧商业观察"),
    makeEntry("soc_xionglvshi", "专业戳轮胎熊律师", "1471143571", "law_civic", "T2", 0.77, [], [], "执业律师兼独立游戏开发；刑民热案评析"),
    makeEntry("soc_sven_shi", "sven_shi", "2382064902", "macro_tech_econ", "T2", 0.83, [], [], "房地产乘数效应、学区教育与城市经济分析"),
    makeEntry("soc_daobili", "皇城根下刀笔吏", "2032759640", "law_civic", "T2", 0.76, [], [], "法律博主，司法实务与婚姻法律分析"),
    makeEntry("soc_wanghailin", "汪海林", "1497714867", "history_culture", "T2", 0.75, [], [], "著名编剧，影视创作批评与行业热评"),
    makeEntry("soc_kailei", "凯雷", "1496883514", "law_civic", "T3", 0.34, [], [], "资深媒体人，港闻与公共事件追踪"),
    makeEntry("soc_liji", "理记", "1907166177", "law_civic", "T3", 0.32, [], [], "硬核时评调查与热点案件追踪"),
    makeEntry("soc_situka98", "斯图卡98", "3279710155", "social_commentary", "T1", 1.05, [], [], "社会民生奇闻与生活热瓜聚合大号"),
    makeEntry("tacg_theresa", "泰蕾莎泰斯塔羅莎", "2621045097", "acg_game", "T1", 1.00, [], [], "动漫博主，ACG与网络舆论吐槽"),
    makeEntry("tacg_yili", "伊利达雷之怒", "3089487123", "acg_game", "T1", 1.04, ["见谏"], ["6872497783"], "魔兽世界公会会长与游戏杂谈（含关联小号 见谏）"),
    makeEntry("tacg_minv", "谜之免女郎X", "3689493785", "acg_game", "T1", 1.02, [], [], "动漫博主、OC超话主持与ACG二创"),
    makeEntry("tacg_lishenle", "里神楽", "1842706721", "acg_game", "T3", 0.33, ["里神楽喵"], ["7971101702"], "动漫博主与ACG日常（含小号 里神楽喵）"),
    makeEntry("mil_muxing", "牧星观海天", "1638620395", "military", "T1", 1.11, ["牧星观天海"], ["6080390942"], "美国航母与西太军力开源情报（含关联号 牧星观天海）"),
    makeEntry("mil_wanghu", "王虎的舰桥", "6545577536", "military", "T1", 1.10, [], [], "海空军装备与防务段子锐评"),
    makeEntry("mil_zhangzhidong", "洋务先驱张之洞", "1914919243", "military", "T2", 0.74, [], [], "中国航展与人民空军军机实拍"),
    makeEntry("mil_huanya", "寰亚SYHP", "5393135816", "geopolitics", "T3", 0.33, [], [], "美俄欧中东国际政治快讯"),
    makeEntry("mil_nanhai", "南海的浪涛", "1142487595", "military", "T1", 1.09, [], [], "南海态势感知专家与军工科普"),
    makeEntry("mil_shamu", "沙姆雄狮_EL", "7399894004", "military", "T1", 1.00, [], [], "中东、北非、东欧军事冲突开源情报"),
    makeEntry("mil_feiyang", "飞扬军事铁背心", "2139949234", "military", "T2", 0.85, ["飞扬军事"], ["1759354161"], "老牌军事论坛代表账号（含原名 飞扬军事）"),
    makeEntry("mil_zhanjia", "战甲装研菌", "5035763146", "military", "T2", 0.70, [], [], "军品战术装备与警务实战科普"),
    makeEntry("ovs_wanshiwu", "纯洁的万事屋", "3359389864", "social_commentary", "T1", 1.04, [], [], "消费维权、家电团购与社会吐槽"),
    makeEntry("ovs_jokie", "Jokielicious", "1930723113", "overseas_life", "T1", 1.12, [], [], "跨文化翻译科普与海外社会观察"),
    makeEntry("ovs_hailanzhu", "海兰珠阿婶", "8013891733", "overseas_life", "T1", 1.13, [], [], "推特海外华人与日美舆情观察吐槽"),
    makeEntry("ovs_yujiaolong", "盖世英雄玉椒龙", "5230132970", "overseas_life", "T1", 1.03, [], [], "欧美社会文化吐槽与海外新鲜事"),
    makeEntry("ovs_laoa", "斯奎奇大王牢A", "9133646850", "overseas_life", "T2", 0.83, [], [], "北美新教伦理与美国社会生态长视频"),
    makeEntry("ovs_feizhouqiuzhang", "某非洲酋长2", "7881210242", "overseas_life", "T3", 0.35, [], [], "日本社会物价与网右话术剖析"),
    makeEntry("ovs_xiaobaitu", "你的充气小白兔", "1676492475", "overseas_life", "T1", 1.05, [], [], "北美社会医疗与高华生态观察"),
    makeEntry("ovs_huangbin", "黄斌", "1604224063", "overseas_life", "T2", 0.82, [], [], "海外国际教育与非洲生活观察"),
    makeEntry("ovs_paingod", "paingod", "1433680664", "overseas_life", "T2", 0.82, [], [], "海外新鲜事视频搬运与航展实拍"),
    makeEntry("pol_jiangyuxingzhou", "江宇行舟", "5971014716", "hard_politics", "T1", 1.09, [], [], "中外政经与历史文化时评"),
    makeEntry("eco_haoqian", "郝倩在欧洲", "1660925262", "macro_tech_econ", "T1", 1.07, [], [], "新浪财经M+Lady，欧洲财经与商业观察"),
    makeEntry("soc_xieneng", "邪能之槌", "6284371042", "social_commentary", "T1", 1.06, [], [], "两性议题与劳动社会热案吐槽"),
    makeEntry("soc_jienigui", "杰尼龟说", "7844581127", "social_commentary", "T1", 1.05, [], [], "婚恋民生与社会热榜问答搬运"),
    makeEntry("soc_zhtttyzh", "zhtttyzh", "7766315775", "social_commentary", "T1", 1.04, [], [], "家庭日常、婚恋热点与AI社会吐槽"),
    makeEntry("mil_woniukeji", "蜗牛柯基", "1015206261", "military", "T1", 1.03, [], [], "美伊俄乌战区军力部署图解开源情报"),
    makeEntry("eco_jiaoqiu", "持续低熵喜欢胶球", "7823553961", "macro_tech_econ", "T1", 1.02, [], [], "AI数学推理、算力电力经济与地缘推演"),
    makeEntry("his_fangwu", "防务的避风港", "2003059572", "history_culture", "T1", 1.02, [], [], "历史博主，南北朝/明宋史剧吐槽与文化杂谈"),
    makeEntry("mil_menghujing", "萌虎鲸", "7304230503", "military", "T1", 1.02, [], [], "航空、航天与核武器科普博主"),
    makeEntry("eco_chengyichong", "成一虫", "1400921537", "macro_tech_econ", "T1", 1.02, [], [], "财政预算背景，价值投资与铜业芯片宏观分析"),
    makeEntry("mil_mengyin", "萌音新视界", "5374609030", "military", "T1", 1.01, [], [], "解放军与俄军军武阅兵防务视频"),
    makeEntry("his_xixihelaozhuo", "西西河老拙", "1615141935", "history_culture", "T1", 1.00, [], [], "党史军史《回望人民军队百年历程》长篇连载"),
    makeEntry("pol_dainanshan", "左右逢源戴南山", "6266820603", "hard_politics", "T1", 0.99, [], [], "戴雨潇小号，国内时政与社会热点评论"),
    makeEntry("eco_tianxingliangduan", "天行两端", "7785029799", "macro_tech_econ", "T1", 1.00, [], [], "宏观PMI、外贸钢材、AI算力与新能源产业分析"),
    makeEntry("pol_xixisifu", "西西厮福", "7229616073", "hard_politics", "T1", 0.96, [], [], "舆论战场对线与社会性别议题吐槽"),
    makeEntry("soc_dapiaoliang", "大漂亮傻事", "7375654205", "social_commentary", "T1", 0.96, [], [], "社会热点吃瓜与文娱民生短评"),
    makeEntry("geo_wangmengyuan", "王孟源dudu", "7004651876", "geopolitics", "T2", 0.76, [], [], "国际战略、外交博弈与俄乌/金融史观长文"),
    makeEntry("geo_lingshi", "领事闲谈", "1444313404", "geopolitics", "T2", 0.74, [], [], "前驻外外事人员，中美关系与外媒译评"),
    makeEntry("soc_waxili", "二逼瓦西里", "2742786365", "social_commentary", "T2", 0.76, [], [], "中年生活随笔、饮食健康与日常吐槽"),
    makeEntry("eco_hanfulai", "大英良心汉弗莱", "5205312904", "macro_tech_econ", "T2", 0.76, [], [], "地方财政循环、AI就业替代与国产产业观察"),
    makeEntry("ovs_joken", "Joken是个runner", "5371314996", "overseas_life", "T2", 0.82, [], [], "NYT/经济学人/卫报外刊编译与书评"),
    makeEntry("soc_chiming", "驰名双标菌", "6190405002", "social_commentary", "T3", 0.38, [], [], "两性婚姻热点与家庭伦理吐槽"),
    makeEntry("ovs_huanya", "寰亚看世界", "6571526548", "overseas_life", "T3", 0.38, [], [], "海外新鲜事综合资讯搬运"),
    makeEntry("mil_shenhailieren", "深海猎人Enterprise-CVN80", "7945835335", "military", "T3", 0.38, [], [], "军武防务资讯与战机追踪"),
    makeEntry("his_wuweiliye", "无为李爷", "3812400789", "history_culture", "T3", 0.38, [], [], "党史军史历史博主"),
    makeEntry("law_wangjiangyu", "王江雨Law", "1068248497", "law_civic", "T3", 0.38, [], [], "香港城大法学院教授，国际法与AI治理法律"),
    makeEntry("his_yipinghaian", "一玶海岸", "2464323931", "history_culture", "T3", 0.38, [], [], "历史博主，新加坡建国史、历史与文化评论"),
    makeEntry("eco_qianhr", "前HR随笔", "6178081953", "macro_tech_econ", "T3", 0.38, [], [], "新能源汽车出海、芯片AI与宏观经济观察"),
    makeEntry("geo_housha", "后沙月光本尊", "2624755655", "geopolitics", "T3", 0.38, [], [], "国际政治史料与美俄印外媒评论"),
    makeEntry("geo_chenping", "眉山论剑陈平", "6616523296", "geopolitics", "T3", 0.38, [], [], "国际地缘与大国战略格局评论"),
    makeEntry("soc_yushizaiye", "御史在野", "2264713730", "social_commentary", "T3", 0.38, [], [], "汽车消费、社会热梗与民生吐槽"),
    makeEntry("mil_china_hangtian", "China航天", "5616492130", "military", "T3", 0.38, [], [], "载人航天与火箭发射航天博主"),
    makeEntry("his_yishiweijian", "以史为鉴V", "5410945006", "history_culture", "T3", 0.38, [], [], "影响力历史大V，《北京的中轴线》文史作者"),
    makeEntry("soc_leisilin", "雷斯林Raist", "2216334181", "social_commentary", "T3", 0.38, [], [], "生活美食、体育旅行与社会文化随笔")
  ];

  const DEFAULT_BASELINE_EXCLUSIONS = [
    "t0mbkeeper", "tombkeeper", "中国新闻周刊", "中国新闻网", "中国警方在线",
    "人民日报", "人民网", "央视新闻", "头条文章", "宝玉xp",
    "开心鸭", "微博会员小秘书", "微博客服", "微博智搜", "微博社交会员",
    "微博红包", "新华社", "新浪新闻", "新浪热点", "来去之间",
    "梁斌penny", "楚团长聊聊天", "阑夕", "高飞"
  ];

  function normalizeText(v) {
    if (v === null || v === undefined) return "";
    return String(v).trim().replace(/\s+/g, " ");
  }

  function normalizeKey(v) {
    return normalizeText(v).toLowerCase();
  }

  function normalizeUid(v) {
    const s = normalizeText(v);
    if (!s) return "";
    const m = s.match(/\d{5,}/);
    return m ? m[0] : "";
  }

  function defaultState() {
    return {
      modelSchemaVersion: MODEL_SCHEMA_VERSION,
      uxModeVersion: UX_MODE_VERSION,
      scanDepthVersion: SCAN_DEPTH_VERSION,
      enabled: true,
      enableMainSite: true,
      autoScanViewport: false,
      showCleanCheckmark: false,
      progressPillCollapsed: false,
      progressPillPosition: "bottom-left",
      hoverAutoCheck: false,
      confirmBeforeBlock: true,
      exemptFollowedUsers: true,
      strictSharedExemption: false,
      muteDefaultMode: "collapse",
      warnThreshold: 2.85,
      highThreshold: 4.5,
      cacheTtlDays: 7,
      followScanMaxPages: 10,
      enabledCategories: {
        hard_politics: true,
        geopolitics: true,
        military: true,
        macro_tech_econ: true,
        law_civic: true,
        history_culture: true,
        overseas_life: true,
        social_commentary: true,
        acg_game: true
      },
      customFeatures: [],
      disabledFeatureIds: [],
      baselineExclusions: DEFAULT_BASELINE_EXCLUSIONS.slice(),
      viewerFollowingUids: [],
      viewerFollowingSyncedAt: 0,
      mutedUsers: [],
      account: {
        uid: "",
        screenName: "",
        checkedAt: 0
      },
      circuitBreaker: {
        tripped: false,
        trippedAt: 0,
        until: 0,
        statusCode: 0,
        endpoint: "",
        reason: ""
      },
      lastSyncAt: 0
    };
  }

  function normalizeMutedEntry(item) {
    if (!item || typeof item !== "object") return null;
    const uid = normalizeUid(item.uid);
    const screenName = normalizeText(item.screenName || item.name || item.screen_name);
    if (!uid && !screenName) return null;
    const key = uid ? `uid:${uid}` : `name:${normalizeKey(screenName)}`;
    const mode = item.mode === "hide" ? "hide" : "collapse";
    const allowedSources = new Set(["manual", "weibo_block", "radar_queue"]);
    const source = allowedSources.has(item.source) ? item.source : "manual";
    return {
      key,
      uid,
      screenName: screenName || uid,
      mode,
      source,
      reason: normalizeText(item.reason),
      addedAt: Number(item.addedAt) || Date.now()
    };
  }

  function normalizeFeatureEntry(item) {
    if (!item || typeof item !== "object") return null;
    const screenName = normalizeText(item.screenName || item.name);
    if (!screenName) return null;
    const rawCat = normalizeText(item.category);
    const category = CATEGORY_META[rawCat]
      ? rawCat
      : (CUSTOM_FEATURE_FALLBACK_MAP[rawCat] || "hard_politics");
    const id = normalizeText(item.id) || `custom_${normalizeKey(screenName)}`;
    const uid = normalizeUid(item.uid);
    const aliases = Array.isArray(item.aliases)
      ? item.aliases.map(normalizeText).filter(Boolean)
      : [];
    const aliasUids = Array.isArray(item.aliasUids)
      ? item.aliasUids.map(normalizeUid).filter(Boolean)
      : [];
    const rawW = Number(item.weight);
    const weight = Number.isFinite(rawW) && rawW > 0
      ? Math.round(Math.min(5, Math.max(0.1, rawW)) * 100) / 100
      : 1.0;
    const { tier, signalColor } = inferSignalTier(weight, normalizeText(item.tier), normalizeText(item.signalColor));
    return {
      id,
      screenName,
      uid,
      aliases,
      aliasUids,
      category,
      tier,
      signalColor,
      weight,
      note: normalizeText(item.note)
    };
  }

  function migrateEnabledCategories(rawCats) {
    const out = {};
    for (const k of Object.keys(CATEGORY_META)) {
      out[k] = true;
    }
    if (!rawCats || typeof rawCats !== "object") {
      return out;
    }
    const legacyDisabledTargets = new Set();
    for (const [legacyKey, targets] of Object.entries(LEGACY_CATEGORY_MAP)) {
      if (Object.prototype.hasOwnProperty.call(rawCats, legacyKey) && rawCats[legacyKey] === false) {
        for (const t of targets) legacyDisabledTargets.add(t);
      }
    }
    for (const k of Object.keys(CATEGORY_META)) {
      if (Object.prototype.hasOwnProperty.call(rawCats, k)) {
        out[k] = rawCats[k] !== false;
      } else if (legacyDisabledTargets.has(k)) {
        out[k] = false;
      }
    }
    return out;
  }

  function normalizeState(raw, now = Date.now()) {
    const base = defaultState();
    const src = raw && typeof raw === "object" ? raw : {};

    const isLegacyUxMode = !(Number(src.uxModeVersion) >= UX_MODE_VERSION);
    base.uxModeVersion = UX_MODE_VERSION;
    const isLegacyScanDepth = !(Number(src.scanDepthVersion) >= SCAN_DEPTH_VERSION);
    base.scanDepthVersion = SCAN_DEPTH_VERSION;
    base.enabled = src.enabled !== false;
    base.enableMainSite = src.enableMainSite !== false;
    base.autoScanViewport = isLegacyUxMode ? false : Boolean(src.autoScanViewport);
    base.showCleanCheckmark = isLegacyUxMode ? false : Boolean(src.showCleanCheckmark);
    base.progressPillCollapsed = Boolean(src.progressPillCollapsed);
    base.progressPillPosition = src.progressPillPosition === "bottom-right" ? "bottom-right" : "bottom-left";
    base.hoverAutoCheck = Boolean(src.hoverAutoCheck);
    base.confirmBeforeBlock = src.confirmBeforeBlock !== false;
    base.exemptFollowedUsers = src.exemptFollowedUsers !== false;
    // Retired in v1.6.0: strictSharedExemption is always false (100% objective scoring)
    base.strictSharedExemption = false;
    base.muteDefaultMode = src.muteDefaultMode === "hide" ? "hide" : "collapse";

    const rawWarn = Number(src.warnThreshold);
    const rawHigh = Number(src.highThreshold);
    const rawScanPages = Number(src.followScanMaxPages);
    const isLegacySchema = !(Number(src.modelSchemaVersion) >= MODEL_SCHEMA_VERSION);

    base.warnThreshold = Number.isFinite(rawWarn) && rawWarn >= 0.5
      ? Math.round(rawWarn * 100) / 100
      : 2.85;
    base.highThreshold = Number.isFinite(rawHigh) && rawHigh >= base.warnThreshold
      ? Math.round(rawHigh * 100) / 100
      : Math.max(4.5, Math.round((base.warnThreshold + 1.5) * 100) / 100);

    const ttl = Number(src.cacheTtlDays);
    base.cacheTtlDays = Number.isFinite(ttl) && ttl >= 1 ? Math.min(30, Math.floor(ttl)) : 7;

    base.followScanMaxPages = Number.isFinite(rawScanPages) && rawScanPages >= 1
      ? Math.min(10, Math.floor(rawScanPages))
      : 10;

    if (src.enabledCategories && typeof src.enabledCategories === "object") {
      base.enabledCategories = migrateEnabledCategories(src.enabledCategories);
    }

    if (Array.isArray(src.customFeatures)) {
      const seen = new Set();
      base.customFeatures = [];
      for (const f of src.customFeatures) {
        const nf = normalizeFeatureEntry(f);
        if (nf && !seen.has(nf.id)) {
          seen.add(nf.id);
          base.customFeatures.push(nf);
        }
      }
    }

    if (Array.isArray(src.disabledFeatureIds)) {
      base.disabledFeatureIds = Array.from(
        new Set(src.disabledFeatureIds.map(normalizeText).filter(Boolean))
      );
    }

    if (Array.isArray(src.baselineExclusions)) {
      base.baselineExclusions = Array.from(
        new Set(src.baselineExclusions.map(normalizeText).filter(Boolean))
      );
    }

    if (Array.isArray(src.viewerFollowingUids)) {
      base.viewerFollowingUids = Array.from(
        new Set(src.viewerFollowingUids.map(normalizeUid).filter(Boolean))
      ).slice(0, 1000);
    }
    base.viewerFollowingSyncedAt = Number(src.viewerFollowingSyncedAt) || 0;

    if (isLegacySchema) {
      const hasNoThreshold = src.warnThreshold === undefined && src.highThreshold === undefined && src.followScanMaxPages === undefined;
      const isV1Standard = rawWarn === 3 && rawHigh === 5 && (!Number.isFinite(rawScanPages) || rawScanPages === 5);
      const isV1Loose = rawWarn === 4 && rawHigh === 7 && (!Number.isFinite(rawScanPages) || rawScanPages === 3);
      const isV1Strict = rawWarn === 2 && rawHigh === 4 && (!Number.isFinite(rawScanPages) || rawScanPages === 8);
      const isV2Standard = Math.abs(rawWarn - 3.4) < 0.05 && Math.abs(rawHigh - 5.5) < 0.05;
      const isV2Loose = Math.abs(rawWarn - 4.2) < 0.05 && Math.abs(rawHigh - 6.5) < 0.05;
      const isV2Strict = Math.abs(rawWarn - 2.4) < 0.05 && Math.abs(rawHigh - 4.2) < 0.05;
      const isV3Standard = Math.abs(rawWarn - 3.1) < 0.05 && Math.abs(rawHigh - 4.7) < 0.05 && (!Number.isFinite(rawScanPages) || rawScanPages === 9);
      const isV3Loose = Math.abs(rawWarn - 3.9) < 0.05 && Math.abs(rawHigh - 5.6) < 0.05 && (!Number.isFinite(rawScanPages) || rawScanPages === 7);
      const isV3Strict = Math.abs(rawWarn - 2.5) < 0.05 && Math.abs(rawHigh - 4.1) < 0.05 && (!Number.isFinite(rawScanPages) || rawScanPages === 10);

      if (hasNoThreshold || isV1Standard || isV2Standard || isV3Standard) {
        base.warnThreshold = SENSITIVITY_PRESETS.standard.warnThreshold;
        base.highThreshold = SENSITIVITY_PRESETS.standard.highThreshold;
        base.followScanMaxPages = SENSITIVITY_PRESETS.standard.followScanMaxPages;
      } else if (isV1Loose || isV2Loose || isV3Loose) {
        base.warnThreshold = SENSITIVITY_PRESETS.loose.warnThreshold;
        base.highThreshold = SENSITIVITY_PRESETS.loose.highThreshold;
        base.followScanMaxPages = SENSITIVITY_PRESETS.loose.followScanMaxPages;
      } else if (isV1Strict || isV2Strict || isV3Strict) {
        base.warnThreshold = SENSITIVITY_PRESETS.strict.warnThreshold;
        base.highThreshold = SENSITIVITY_PRESETS.strict.highThreshold;
        base.followScanMaxPages = SENSITIVITY_PRESETS.strict.followScanMaxPages;
      }
      base.baselineExclusions = Array.from(
        new Set([...base.baselineExclusions, ...DEFAULT_BASELINE_EXCLUSIONS])
      );
    }
    base.modelSchemaVersion = MODEL_SCHEMA_VERSION;
    if (
      isLegacyScanDepth &&
      (src.followScanMaxPages === undefined || rawScanPages === 7 || rawScanPages === 9)
    ) {
      base.followScanMaxPages = 10;
    }

    if (Array.isArray(src.mutedUsers)) {
      const byKey = new Map();
      for (const m of src.mutedUsers) {
        const nm = normalizeMutedEntry(m);
        if (!nm) continue;
        const existing = byKey.get(nm.key);
        if (!existing || (nm.uid && !existing.uid)) {
          byKey.set(nm.key, nm);
        }
      }
      base.mutedUsers = Array.from(byKey.values());
    }

    if (src.account && typeof src.account === "object") {
      base.account = {
        uid: normalizeUid(src.account.uid),
        screenName: normalizeText(src.account.screenName),
        checkedAt: Number(src.account.checkedAt) || 0
      };
    }

    if (src.circuitBreaker && typeof src.circuitBreaker === "object") {
      const rawTripped = Boolean(src.circuitBreaker.tripped);
      const trippedAt = Number(src.circuitBreaker.trippedAt) || 0;
      const endpoint = normalizeText(src.circuitBreaker.endpoint);
      let until = Number(src.circuitBreaker.until) || 0;
      if (rawTripped && until <= 0 && trippedAt > 0) {
        until = trippedAt + 10 * 60 * 1000;
      }
      // Official blacklist sync (/ajax/setting/getFilteredUsers) is auxiliary and must never lock radar scans
      const isAuxiliaryEndpoint = endpoint.includes("getFilteredUsers");
      const tripped = rawTripped && !isAuxiliaryEndpoint && until > 0 && now < until;
      base.circuitBreaker = {
        tripped,
        trippedAt: tripped ? trippedAt : 0,
        until: tripped ? until : 0,
        statusCode: tripped ? Number(src.circuitBreaker.statusCode) || 0 : 0,
        endpoint: tripped ? endpoint : "",
        reason: tripped ? normalizeText(src.circuitBreaker.reason) : ""
      };
    }

    base.lastSyncAt = Number(src.lastSyncAt) || 0;
    return base;
  }

  function formatBreakerSummary(cb, now = Date.now()) {
    if (!cb || !cb.tripped) return "";
    const until = Number(cb.until) || 0;
    const remainSec = until > now ? Math.max(1, Math.ceil((until - now) / 1000)) : 0;
    const min = Math.max(1, Math.ceil(remainSec / 60));
    const remainText = remainSec > 0
      ? (remainSec >= 60 ? `约 ${min} 分钟后自动恢复` : `约 ${remainSec} 秒后自动恢复`)
      : "即将恢复";
    return `请求有点快，休息冷却中（${remainText}，本地屏蔽仍正常生效）`;
  }

  function getActiveFeatureMatrix(state) {
    const st = normalizeState(state);
    const disabled = new Set(st.disabledFeatureIds);
    const all = [];
    const seenIds = new Set();

    for (const item of DEFAULT_FEATURE_MATRIX) {
      if (disabled.has(item.id)) continue;
      if (!st.enabledCategories[item.category]) continue;
      seenIds.add(item.id);
      all.push(item);
    }
    for (const item of st.customFeatures) {
      if (seenIds.has(item.id) || disabled.has(item.id)) continue;
      if (!st.enabledCategories[item.category]) continue;
      seenIds.add(item.id);
      all.push(item);
    }
    return all;
  }

  function buildFeatureLookup(state) {
    const matrix = getActiveFeatureMatrix(state);
    const byName = new Map();
    const byUid = new Map();
    for (const entry of matrix) {
      const names = [entry.screenName, ...(entry.aliases || [])];
      for (const n of names) {
        const k = normalizeKey(n);
        if (k) byName.set(k, { entry, matchedAlias: n !== entry.screenName ? n : "" });
      }
      if (entry.uid) {
        const u = normalizeUid(entry.uid);
        if (u) byUid.set(u, { entry, matchedAlias: "" });
      }
      const aliasUids = Array.isArray(entry.aliasUids) ? entry.aliasUids : [];
      for (let i = 0; i < aliasUids.length; i += 1) {
        const au = normalizeUid(aliasUids[i]);
        if (au && !byUid.has(au)) {
          const aliasName = (entry.aliases && entry.aliases[i]) || "关联小号";
          byUid.set(au, { entry, matchedAlias: aliasName });
        }
      }
    }
    return { matrix, byName, byUid };
  }

  function buildExclusionSet(state) {
    const st = normalizeState(state);
    const set = new Set();
    for (const item of st.baselineExclusions) {
      const k = normalizeKey(item);
      if (k) set.add(k);
    }
    return set;
  }

  function computeProbabilityFromScore(score, matchedCount = 1) {
    if (!(matchedCount > 0) || !(score > 0)) return 0;
    const p = 100 / (1 + Math.exp(-1.35 * (score - 2.75)));
    return Math.max(1, Math.min(99, Math.round(p)));
  }

  function classifyScoreLevel(score, matchedCount, state) {
    const st = normalizeState(state);
    if (!(matchedCount > 0) || !(score > 0)) return "none";
    if (score >= st.highThreshold) return "high";
    if (score >= st.warnThreshold) return "warn";
    return "low";
  }

  function classifyHitLevel(scoreOrCount, state) {
    return classifyScoreLevel(scoreOrCount, scoreOrCount > 0 ? 1 : 0, state);
  }

  function matchSelfFeature(user, state) {
    if (!user) return null;
    const st = normalizeState(state);
    const uid = normalizeUid(user.uid || user.idstr || user.id);
    if (uid && st.account && st.account.uid && uid === st.account.uid) return null;
    if (uid && Array.isArray(st.viewerFollowingUids) && st.viewerFollowingUids.includes(uid)) return null;

    const { byName, byUid } = buildFeatureLookup(st);
    const name = normalizeKey(user.screenName || user.screen_name || user.name);
    const exclusions = buildExclusionSet(st);
    if ((name && exclusions.has(name)) || (uid && exclusions.has(uid))) return null;
    const found = (uid && byUid.get(uid)) || (name && byName.get(name));
    if (!found) return null;
    const entryId = String(found.entry.id || "");
    const isCustom = entryId.startsWith("custom_") || entryId.startsWith("custom-");
    const { tier, signalColor } = inferSignalTier(found.entry.weight, found.entry.tier, found.entry.signalColor);
    if (!isCustom && tier !== "T1") return null;
    const cat = CATEGORY_META[found.entry.category] || { label: found.entry.category, shortLabel: found.entry.category };
    return {
      entry: found.entry,
      tier,
      signalColor,
      categoryLabel: cat.shortLabel || cat.label,
      categoryFullLabel: cat.label
    };
  }

  function evaluateFollowing(followingList, state, meta = {}) {
    const st = normalizeState(state);
    const { byName, byUid } = buildFeatureLookup(st);
    const exclusions = buildExclusionSet(st);
    const viewerSet = new Set(st.viewerFollowingUids || []);

    const targetUid = normalizeUid(meta.uid);
    const simulateVisitor = Boolean(meta.simulateVisitor);
    const isSelf = Boolean(meta.isSelf || (targetUid && st.account && st.account.uid && targetUid === st.account.uid));
    const viewerFollowing = Boolean(meta.viewerFollowing || (targetUid && viewerSet.has(targetUid)));
    const verifiedType = meta.verifiedType !== undefined && meta.verifiedType !== null && meta.verifiedType !== ""
      ? Number(meta.verifiedType)
      : -1;
    const isOrgVerified = Number.isFinite(verifiedType) && verifiedType >= 1 && verifiedType <= 7;
    let exemptReason = "";
    if (!simulateVisitor) {
      if (isSelf) exemptReason = "self";
      else if (isOrgVerified) exemptReason = "org_verified";
      else if (st.exemptFollowedUsers && viewerFollowing) exemptReason = "following";
    }

    const list = Array.isArray(followingList) ? followingList : [];
    const hitByEntryId = new Map();
    const categoryCounts = {};
    for (const c of Object.keys(CATEGORY_META)) categoryCounts[c] = 0;

    let excludedCount = 0;
    for (const raw of list) {
      let uid = "";
      let name = "";
      if (typeof raw === "string") {
        name = normalizeText(raw);
        if (/^\d{5,}$/.test(name)) uid = name;
      } else if (raw && typeof raw === "object") {
        uid = normalizeUid(raw.uid || raw.idstr || raw.id);
        name = normalizeText(raw.screenName || raw.screen_name || raw.name);
      }
      const nameKey = normalizeKey(name);
      if ((nameKey && exclusions.has(nameKey)) || (uid && exclusions.has(uid))) {
        excludedCount += 1;
        continue;
      }

      const matched = (uid && byUid.get(uid)) || (nameKey && byName.get(nameKey));
      if (!matched) continue;

      const { entry, matchedAlias } = matched;
      if (!hitByEntryId.has(entry.id)) {
        const entryUids = [
          normalizeUid(entry.uid),
          ...(Array.isArray(entry.aliasUids) ? entry.aliasUids.map(normalizeUid) : [])
        ].filter(Boolean);
        const sharedWithViewer = !simulateVisitor && entryUids.some((u) => viewerSet.has(u));
        const baseWeight = Number(entry.weight) || 1.0;
        const { tier, signalColor } = inferSignalTier(baseWeight, entry.tier, entry.signalColor);
        // v1.6.0 Objective Scoring Principle: sharedExempt is permanently false
        const sharedExempt = false;
        const isCore = tier === "T1";
        hitByEntryId.set(entry.id, {
          id: entry.id,
          uid: entry.uid || "",
          name: entry.screenName,
          category: entry.category,
          categoryLabel: (CATEGORY_META[entry.category] && CATEGORY_META[entry.category].shortLabel) || entry.category,
          tier,
          signalColor,
          weight: baseWeight,
          effectiveWeight: baseWeight,
          isCore,
          sharedWithViewer,
          sharedExempt,
          matchedNames: new Set([name || entry.screenName]),
          viaAlias: matchedAlias || ""
        });
      } else {
        const rec = hitByEntryId.get(entry.id);
        rec.matchedNames.add(name || entry.screenName);
      }
    }

    const tierRank = { T1: 0, T2: 1, T3: 2 };
    const hitItems = [];
    for (const rec of hitByEntryId.values()) {
      categoryCounts[rec.category] = (categoryCounts[rec.category] || 0) + 1;
      hitItems.push({
        id: rec.id,
        uid: rec.uid,
        name: rec.name,
        category: rec.category,
        categoryLabel: rec.categoryLabel,
        tier: rec.tier,
        signalColor: rec.signalColor,
        weight: rec.weight,
        effectiveWeight: rec.effectiveWeight,
        isCore: rec.isCore,
        sharedWithViewer: rec.sharedWithViewer,
        sharedExempt: rec.sharedExempt,
        matchedNames: Array.from(rec.matchedNames),
        viaAlias: rec.viaAlias
      });
    }
    hitItems.sort((a, b) => {
      const tr = (tierRank[a.tier] ?? 9) - (tierRank[b.tier] ?? 9);
      if (tr !== 0) return tr;
      return (b.weight || 0) - (a.weight || 0);
    });

    const matchedCount = hitItems.length;
    const t1ByCat = new Map();
    const t2ByCat = new Map();
    const t3ByCat = new Map();
    let redCount = 0;
    let yellowCount = 0;
    let grayCount = 0;
    const yellowCategories = new Set();

    for (const item of hitItems) {
      if (!(item.effectiveWeight > 0)) continue;
      if (item.tier === "T1") {
        if (!t1ByCat.has(item.category)) t1ByCat.set(item.category, []);
        t1ByCat.get(item.category).push(item.effectiveWeight);
        redCount += 1;
      } else if (item.tier === "T2") {
        if (!t2ByCat.has(item.category)) t2ByCat.set(item.category, []);
        t2ByCat.get(item.category).push(item.effectiveWeight);
        yellowCategories.add(item.category);
        yellowCount += 1;
      } else {
        if (!t3ByCat.has(item.category)) t3ByCat.set(item.category, []);
        t3ByCat.get(item.category).push(item.effectiveWeight);
        grayCount += 1;
      }
    }

    let redSum = 0;
    for (const weights of t1ByCat.values()) {
      weights.sort((a, b) => b - a);
      for (let i = 0; i < weights.length; i += 1) {
        const m = i < 2 ? 1.0 : (i === 2 ? 0.85 : 0.70);
        redSum += weights[i] * m;
      }
    }

    let yellowRaw = 0;
    for (const weights of t2ByCat.values()) {
      weights.sort((a, b) => b - a);
      for (let i = 0; i < weights.length; i += 1) {
        const m = i === 0 ? 1.0 : (i === 1 ? 0.88 : (i === 2 ? 0.72 : 0.58));
        yellowRaw += weights[i] * m;
      }
    }

    let grayRaw = 0;
    for (const weights of t3ByCat.values()) {
      weights.sort((a, b) => b - a);
      for (let i = 0; i < weights.length; i += 1) {
        const m = i === 0 ? 1.0 : (i === 1 ? 0.70 : 0.50);
        grayRaw += weights[i] * m;
      }
    }

    const scannedCount = Number(meta.scannedCount) || list.length;
    const friendsCount = Math.max(Number(meta.friendsCount) || 0, scannedCount);
    const logRatio = Math.max(0, Math.log(Math.max(friendsCount, 150) / 350));

    const yellowSat = yellowRaw > 0 ? 2.8 * Math.log(1 + yellowRaw / 2.8) : 0;
    const graySat = grayRaw > 0 ? 0.80 * Math.log(1 + grayRaw / 0.80) : 0;
    const yellowEff = yellowRaw > 0 ? yellowSat / (1 + 0.10 * logRatio) : 0;
    const grayEff = grayRaw > 0 ? graySat / (1 + 0.35 * logRatio) : 0;

    const rawScore = redSum + yellowSat + graySat;
    let score = redSum + yellowEff + grayEff;

    // Specificity Gate: pure Gray or shallow Yellow without any Red anchor cannot cross warnThreshold
    if (score > 0 && redCount === 0 && !(yellowCount >= 4 && yellowCategories.size >= 3)) {
      score = Math.min(score, Math.max(0, st.warnThreshold - 0.20));
    }
    score = Math.round(score * 100) / 100;

    const effectiveHitCount = hitItems.filter((x) => x.effectiveWeight > 0).length;
    const probability = exemptReason ? 0 : computeProbabilityFromScore(score, effectiveHitCount);
    const level = exemptReason ? "none" : classifyScoreLevel(score, effectiveHitCount, st);
    const isGrayOnly = matchedCount > 0 && redCount === 0 && yellowCount === 0 && grayCount > 0;

    return {
      algoVersion: ALGO_VERSION,
      uid: targetUid,
      screenName: normalizeText(meta.screenName),
      followersCount: Number(meta.followersCount) || 0,
      friendsCount,
      scannedCount,
      excludedCount,
      hiddenFollowing: Boolean(meta.hiddenFollowing),
      viewerFollowing,
      verifiedType,
      exemptReason,
      simulateVisitor,
      scanMode: meta.scanMode || "full",
      fastSkippedExempt: Boolean(meta.fastSkippedExempt),
      hitCount: matchedCount,
      matchedCount,
      effectiveHitCount,
      tierCounts: { T1: redCount, T2: yellowCount, T3: grayCount },
      colorCounts: { red: redCount, yellow: yellowCount, gray: grayCount },
      isGrayOnly,
      scoreBreakdown: {
        redSum: Math.round(redSum * 100) / 100,
        yellowEff: Math.round(yellowEff * 100) / 100,
        grayEff: Math.round(grayEff * 100) / 100
      },
      rawScore: Math.round(rawScore * 100) / 100,
      score,
      probability,
      level,
      hitItems,
      categoryCounts,
      checkedAt: Number(meta.checkedAt) || Date.now()
    };
  }

  function findMutedMatch(user, stateOrMuted) {
    if (!user) return null;
    const mutedList = Array.isArray(stateOrMuted)
      ? stateOrMuted
      : (stateOrMuted && Array.isArray(stateOrMuted.mutedUsers) ? stateOrMuted.mutedUsers : []);
    if (mutedList.length === 0) return null;

    const uid = normalizeUid(user.uid || user.idstr || user.id);
    const nameKey = normalizeKey(user.screenName || user.screen_name || user.name);

    if (uid) {
      for (const m of mutedList) {
        if (m.uid && m.uid === uid) return m;
      }
    }
    if (nameKey) {
      for (const m of mutedList) {
        if (m.screenName && normalizeKey(m.screenName) === nameKey) return m;
      }
    }
    return null;
  }

  function upsertMutedUser(state, entry) {
    const st = normalizeState(state);
    const nm = normalizeMutedEntry({
      ...entry,
      mode: entry.mode || st.muteDefaultMode
    });
    if (!nm) return st;

    const out = [];
    let replaced = false;
    for (const cur of st.mutedUsers) {
      const sameUid = nm.uid && cur.uid && cur.uid === nm.uid;
      const sameName = nm.screenName && cur.screenName &&
        normalizeKey(cur.screenName) === normalizeKey(nm.screenName);
      if (sameUid || sameName || cur.key === nm.key) {
        if (!replaced) {
          out.push({
            ...cur,
            ...nm,
            uid: nm.uid || cur.uid,
            screenName: nm.screenName || cur.screenName,
            key: (nm.uid || cur.uid) ? `uid:${nm.uid || cur.uid}` : cur.key,
            addedAt: cur.addedAt || nm.addedAt
          });
          replaced = true;
        }
      } else {
        out.push(cur);
      }
    }
    if (!replaced) {
      out.unshift(nm);
    }
    return normalizeState({ ...st, mutedUsers: out });
  }

  function removeMutedUser(state, target) {
    const st = normalizeState(state);
    const uid = normalizeUid(target && (target.uid || target.key));
    const nameKey = normalizeKey(target && (target.screenName || target.name));
    const key = normalizeText(target && target.key);
    const next = st.mutedUsers.filter((m) => {
      if (key && m.key === key) return false;
      if (uid && m.uid === uid) return false;
      if (nameKey && normalizeKey(m.screenName) === nameKey) return false;
      return true;
    });
    return normalizeState({ ...st, mutedUsers: next });
  }

  function exportConfigJson(state, scope = "all") {
    const st = normalizeState(state);
    const payload = {
      schema: "wbr-config-v1",
      exportedAt: new Date().toISOString(),
      scope
    };
    if (scope === "muted" || scope === "all") {
      payload.mutedUsers = st.mutedUsers;
    }
    if (scope === "features" || scope === "all") {
      payload.warnThreshold = st.warnThreshold;
      payload.highThreshold = st.highThreshold;
      payload.cacheTtlDays = st.cacheTtlDays;
      payload.followScanMaxPages = st.followScanMaxPages;
      payload.exemptFollowedUsers = st.exemptFollowedUsers;
      payload.strictSharedExemption = st.strictSharedExemption;
      payload.enabledCategories = st.enabledCategories;
      payload.customFeatures = st.customFeatures;
      payload.disabledFeatureIds = st.disabledFeatureIds;
      payload.baselineExclusions = st.baselineExclusions;
    }
    return payload;
  }

  function importConfigJson(currentState, rawJson, mode = "merge") {
    const st = normalizeState(currentState);
    const data = typeof rawJson === "string" ? JSON.parse(rawJson) : rawJson;
    if (!data || typeof data !== "object") {
      throw new Error("无效的 JSON 配置格式");
    }

    const next = { ...st };
    if (Array.isArray(data.mutedUsers)) {
      if (mode === "replace") {
        next.mutedUsers = data.mutedUsers;
      } else {
        let merged = normalizeState(next);
        for (const m of data.mutedUsers) {
          merged = upsertMutedUser(merged, m);
        }
        next.mutedUsers = merged.mutedUsers;
      }
    }
    if (Array.isArray(data.customFeatures)) {
      if (mode === "replace") {
        next.customFeatures = data.customFeatures;
      } else {
        const byId = new Map(st.customFeatures.map((f) => [f.id, f]));
        for (const f of data.customFeatures) {
          const nf = normalizeFeatureEntry(f);
          if (nf) byId.set(nf.id, nf);
        }
        next.customFeatures = Array.from(byId.values());
      }
    }
    if (Array.isArray(data.baselineExclusions)) {
      next.baselineExclusions = mode === "replace"
        ? data.baselineExclusions
        : Array.from(new Set([...st.baselineExclusions, ...data.baselineExclusions]));
    }
    if (Array.isArray(data.disabledFeatureIds)) {
      next.disabledFeatureIds = data.disabledFeatureIds;
    }
    if (data.enabledCategories && typeof data.enabledCategories === "object") {
      next.enabledCategories = migrateEnabledCategories({ ...st.enabledCategories, ...data.enabledCategories });
    }
    if (data.warnThreshold !== undefined) next.warnThreshold = data.warnThreshold;
    if (data.highThreshold !== undefined) next.highThreshold = data.highThreshold;
    if (data.cacheTtlDays !== undefined) next.cacheTtlDays = data.cacheTtlDays;
    if (data.followScanMaxPages !== undefined) next.followScanMaxPages = data.followScanMaxPages;
    if (data.exemptFollowedUsers !== undefined) next.exemptFollowedUsers = data.exemptFollowedUsers;
    // strictSharedExemption retired in v1.6.0 (ignored)
    if (data.modelSchemaVersion !== undefined) next.modelSchemaVersion = data.modelSchemaVersion;

    return normalizeState(next);
  }

  function createCacheStore(idbFactory) {
    const idb = idbFactory || (typeof indexedDB !== "undefined" ? indexedDB : null);
    const mem = new Map();
    const IDB_TIMEOUT_MS = 3000;
    let dbPromise = null;

    function buildCacheKey(uid, screenName) {
      const nu = normalizeUid(uid);
      if (nu) return `uid:${nu}`;
      const nn = normalizeKey(screenName);
      return nn ? `name:${nn}` : "";
    }

    function openDb() {
      if (!idb) return Promise.resolve(null);
      if (dbPromise) return dbPromise;
      dbPromise = new Promise((resolve) => {
        let settled = false;
        const finish = (db) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (!db) dbPromise = null;
          resolve(db || null);
        };
        const timer = setTimeout(() => finish(null), IDB_TIMEOUT_MS);
        try {
          const req = idb.open(DB_NAME, DB_VERSION);
          req.onupgradeneeded = (ev) => {
            const db = ev.target.result;
            if (!db.objectStoreNames.contains(DB_STORE)) {
              const store = db.createObjectStore(DB_STORE, { keyPath: "cacheKey" });
              store.createIndex("uid", "uid", { unique: false });
              store.createIndex("checkedAt", "checkedAt", { unique: false });
            } else if (ev.oldVersion < DB_VERSION && ev.target.transaction) {
              ev.target.transaction.objectStore(DB_STORE).clear();
            }
          };
          req.onsuccess = () => finish(req.result);
          req.onerror = () => finish(null);
          req.onblocked = () => finish(null);
        } catch (_) {
          finish(null);
        }
      });
      return dbPromise;
    }

    function isFresh(record, ttlDays = 7, now = Date.now()) {
      if (!record || !record.checkedAt) return false;
      if (!COMPATIBLE_ALGO_VERSIONS.has(record.algoVersion)) return false;
      const ttlMs = Math.max(1, Number(ttlDays) || 7) * 86400 * 1000;
      return (now - Number(record.checkedAt)) <= ttlMs;
    }

    async function get(uid, screenName, ttlDays = 7, now = Date.now()) {
      const keys = [];
      const uKey = uid ? buildCacheKey(uid, "") : "";
      const nKey = screenName ? buildCacheKey("", screenName) : "";
      if (uKey) keys.push(uKey);
      if (nKey && nKey !== uKey) keys.push(nKey);
      if (keys.length === 0) return null;

      const db = await openDb();
      if (!db) {
        for (const k of keys) {
          const rec = mem.get(k);
          if (rec && isFresh(rec, ttlDays, now)) return rec;
        }
        return null;
      }

      for (const k of keys) {
        const rec = await new Promise((resolve) => {
          let settled = false;
          const done = (val) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(val);
          };
          const timer = setTimeout(() => done(null), IDB_TIMEOUT_MS);
          try {
            const tx = db.transaction(DB_STORE, "readonly");
            const req = tx.objectStore(DB_STORE).get(k);
            req.onsuccess = () => done(req.result || null);
            req.onerror = () => done(null);
            tx.onabort = () => done(null);
            tx.onerror = () => done(null);
          } catch (_) {
            done(null);
          }
        });
        if (rec && isFresh(rec, ttlDays, now)) return rec;
      }
      return null;
    }

    async function put(record) {
      if (!record) return null;
      const cacheKey = buildCacheKey(record.uid, record.screenName);
      if (!cacheKey) return null;
      const full = {
        ...record,
        cacheKey,
        checkedAt: Number(record.checkedAt) || Date.now()
      };

      const db = await openDb();
      if (!db) {
        mem.set(cacheKey, full);
        if (record.uid && record.screenName) {
          mem.set(buildCacheKey("", record.screenName), full);
        }
        return full;
      }

      await new Promise((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(done, IDB_TIMEOUT_MS);
        try {
          const tx = db.transaction(DB_STORE, "readwrite");
          const store = tx.objectStore(DB_STORE);
          store.put(full);
          if (record.uid && record.screenName) {
            store.put({
              ...full,
              cacheKey: buildCacheKey("", record.screenName)
            });
          }
          tx.oncomplete = done;
          tx.onerror = done;
          tx.onabort = done;
        } catch (_) {
          done();
        }
      });
      return full;
    }

    async function getMany(uids, ttlDays = 7, now = Date.now()) {
      const list = Array.isArray(uids) ? uids.map(normalizeUid).filter(Boolean) : [];
      const out = {};
      if (list.length === 0) return out;
      const db = await openDb();
      if (!db) {
        for (const u of list) {
          const rec = mem.get(`uid:${u}`);
          if (rec && isFresh(rec, ttlDays, now)) out[u] = rec;
        }
        return out;
      }
      await new Promise((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(done, IDB_TIMEOUT_MS);
        try {
          const tx = db.transaction(DB_STORE, "readonly");
          const store = tx.objectStore(DB_STORE);
          let pending = list.length;
          tx.onabort = done;
          tx.onerror = done;
          for (const u of list) {
            const req = store.get(`uid:${u}`);
            req.onsuccess = () => {
              const rec = req.result;
              if (rec && isFresh(rec, ttlDays, now)) out[u] = rec;
              pending -= 1;
              if (pending === 0) done();
            };
            req.onerror = () => {
              pending -= 1;
              if (pending === 0) done();
            };
          }
        } catch (_) {
          done();
        }
      });
      return out;
    }

    async function count(ttlDays = 7, now = Date.now()) {
      const db = await openDb();
      if (!db) {
        const uniq = new Set();
        for (const rec of mem.values()) {
          if (isFresh(rec, ttlDays, now)) {
            uniq.add(rec.uid || rec.cacheKey);
          }
        }
        return uniq.size;
      }
      return new Promise((resolve) => {
        let settled = false;
        const done = (val) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(val);
        };
        const timer = setTimeout(() => done(0), IDB_TIMEOUT_MS);
        try {
          const tx = db.transaction(DB_STORE, "readonly");
          const req = tx.objectStore(DB_STORE).getAll();
          req.onsuccess = () => {
            const uniq = new Set();
            for (const rec of req.result || []) {
              if (isFresh(rec, ttlDays, now)) {
                uniq.add(rec.uid || rec.cacheKey);
              }
            }
            done(uniq.size);
          };
          req.onerror = () => done(0);
          tx.onabort = () => done(0);
          tx.onerror = () => done(0);
        } catch (_) {
          done(0);
        }
      });
    }

    async function clear() {
      mem.clear();
      const db = await openDb();
      if (!db) return;
      await new Promise((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(done, IDB_TIMEOUT_MS);
        try {
          const tx = db.transaction(DB_STORE, "readwrite");
          tx.objectStore(DB_STORE).clear();
          tx.oncomplete = done;
          tx.onerror = done;
          tx.onabort = done;
        } catch (_) {
          done();
        }
      });
    }

    return { get, put, getMany, count, clear, buildCacheKey, isFresh };
  }

  return {
    STORAGE_KEY,
    DB_NAME,
    DB_VERSION,
    DB_STORE,
    ALGO_VERSION,
    COMPATIBLE_ALGO_VERSIONS,
    MODEL_SCHEMA_VERSION,
    SCAN_DEPTH_VERSION,
    CATEGORY_META,
    LEGACY_CATEGORY_MAP,
    CUSTOM_FEATURE_FALLBACK_MAP,
    SIGNAL_TIER_META,
    SENSITIVITY_PRESETS,
    detectSensitivityPreset,
    formatCompactCount,
    inferSignalTier,
    DEFAULT_FEATURE_MATRIX,
    DEFAULT_BASELINE_EXCLUSIONS,
    normalizeText,
    normalizeKey,
    normalizeUid,
    defaultState,
    normalizeState,
    formatBreakerSummary,
    getActiveFeatureMatrix,
    buildFeatureLookup,
    buildExclusionSet,
    computeProbabilityFromScore,
    classifyScoreLevel,
    classifyHitLevel,
    matchSelfFeature,
    evaluateFollowing,
    findMutedMatch,
    upsertMutedUser,
    removeMutedUser,
    exportConfigJson,
    importConfigJson,
    createCacheStore
  };
});
