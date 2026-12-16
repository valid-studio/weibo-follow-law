/**
 * MAIN world bridge for Weibo Main Site (weibo.com/*, www.weibo.com/*) and Search (s.weibo.com/*)
 * - Passively observes Weibo Pro Next XHR/Fetch API payloads to build screenName <-> uid index
 *   and capture loaded buildComments commenters for virtual-scroller posts
 * - Walks Vue3 __vueParentComponent metadata on Feed cards, Comment items, and ProfileHeader
 * - Stamps & updates authoritative data-wbr-uid / data-wbr-uname onto DOM nodes (recycled-safe)
 */
(function () {
  "use strict";

  if (window.__wbrWeiboBridgeLoaded) return;
  window.__wbrWeiboBridgeLoaded = true;

  const nameToUid = new Map();
  const uidToName = new Map();
  const uidToMeta = new Map();
  const MAX_UID_META = 2000;
  const capturedCommentsByKey = new Map(); // uid -> { uid, screenName, snippet, profileHint }
  const MAX_CAPTURED_COMMENTS = 200;
  let lastPathForComments = "";
  let lastKnownPath = window.location ? (window.location.pathname || "") : "";
  let bridgeEnabled = true;
  const rawFetch = typeof window.fetch === "function" ? window.fetch.bind(window) : null;

  const WBR_USER_ATTRS = [
    "data-wbr-uid",
    "data-wbr-uname",
    "data-wbr-ufollowing",
    "data-wbr-uvtype",
    "data-wbr-ufriends",
    "data-wbr-ufollowers"
  ];

  const USER_ANCHOR_SELECTOR =
    'a[href^="/n/"], a[href*="weibo.com/n/"], a[href*="s.weibo.com/n/"], a[usercard], a[href*="/u/"], a[href*="weibo.com/u/"], a[href*="s.weibo.com/u/"]';

  const SEARCH_CARD_SELECTOR = '.card-wrap, [class*="card-wrap"], [class*="Card_wrap"]';

  function isSearchOrigin() {
    try {
      const host = String((window.location && window.location.hostname) || "").toLowerCase();
      if (host) return host === "s.weibo.com";
      return String(window.location.origin || "") === "https://s.weibo.com";
    } catch (_) {
      return false;
    }
  }

  function isMainSiteOrigin() {
    try {
      const host = String((window.location && window.location.hostname) || "").toLowerCase();
      if (host) return host === "weibo.com" || host === "www.weibo.com";
      const origin = String((window.location && window.location.origin) || "").toLowerCase();
      return origin === "https://weibo.com" || origin === "https://www.weibo.com";
    } catch (_) {
      return false;
    }
  }

  function getSameOriginConfigUrl() {
    const origin = String((window.location && window.location.origin) || "").toLowerCase();
    const base =
      origin === "https://www.weibo.com" || origin === "https://weibo.com"
        ? origin
        : "https://weibo.com";
    return `${base}/ajax/config/get_config`;
  }

  const NON_PROFILE_FIRST_SEGMENTS = new Set([
    "home",
    "mygroups",
    "fav",
    "detail",
    "set",
    "p",
    "u",
    "n",
    "search",
    "hot",
    "tv",
    "a",
    "login",
    "signup",
    "ajax",
    "ttarticle",
    "newlogin"
  ]);

  function clearWbrUserAttrs(el) {
    if (!el || typeof el.removeAttribute !== "function") return;
    for (const attr of WBR_USER_ATTRS) {
      el.removeAttribute(attr);
    }
  }

  function clearProfileRouteAttrs() {
    if (!document.documentElement) return;
    document.documentElement.removeAttribute("data-wbr-profile-uid");
    document.documentElement.removeAttribute("data-wbr-profile-uname");
    document.documentElement.removeAttribute("data-wbr-profile-route");
  }

  function handleRouteMaybeChanged() {
    const curPath = window.location ? (window.location.pathname || "") : "";
    if (curPath !== lastKnownPath) {
      lastKnownPath = curPath;
      lastPathForComments = curPath;
      capturedCommentsByKey.clear();
      clearProfileRouteAttrs();
    }
  }

  function installRouteChangeHooks() {
    if (window.history && typeof window.history.pushState === "function") {
      const origPushState = window.history.pushState;
      window.history.pushState = function () {
        const ret = origPushState.apply(this, arguments);
        try {
          handleRouteMaybeChanged();
        } catch (_) {}
        return ret;
      };
    }
    if (window.history && typeof window.history.replaceState === "function") {
      const origReplaceState = window.history.replaceState;
      window.history.replaceState = function () {
        const ret = origReplaceState.apply(this, arguments);
        try {
          handleRouteMaybeChanged();
        } catch (_) {}
        return ret;
      };
    }
    if (typeof window.addEventListener === "function") {
      window.addEventListener("popstate", handleRouteMaybeChanged, true);
      window.addEventListener("hashchange", handleRouteMaybeChanged, true);
    }
  }

  installRouteChangeHooks();

  function safeDecodeUriComponent(val) {
    try {
      return decodeURIComponent(String(val || ""));
    } catch (_) {
      return String(val || "");
    }
  }

  function doesProfileInfoMatchCurrentRoute(reqUrl, u, curPath) {
    if (!curPath || !u) return false;
    const uid = String(u.uid || u.idstr || u.id || "").trim();
    if (!/^\d{5,}$/.test(uid)) return false;
    const uname = String(u.screenName || u.screen_name || u.name || "").trim().toLowerCase();
    const udomain = String(u.domain || "").trim().toLowerCase();

    let reqUid = "";
    let reqScreenName = "";
    let reqCustom = "";
    if (reqUrl) {
      try {
        const parsed = new URL(String(reqUrl), window.location.origin);
        reqUid = String(parsed.searchParams.get("uid") || "").trim();
        reqScreenName = String(parsed.searchParams.get("screen_name") || "").trim().toLowerCase();
        reqCustom = String(parsed.searchParams.get("custom") || "").trim().toLowerCase();
      } catch (_) {}
    }

    const uMatch = curPath.match(/^\/u\/(\d{5,})(?:[/?#]|$)/);
    if (uMatch) {
      return uid === uMatch[1];
    }

    const nMatch = curPath.match(/^\/n\/([^/?#]+)/);
    if (nMatch) {
      const pathNick = safeDecodeUriComponent(nMatch[1]).trim().toLowerCase();
      if (!pathNick) return false;
      if (uname && uname === pathNick) return true;
      if (udomain && udomain === pathNick) return true;
      if (reqScreenName && reqScreenName === pathNick) return true;
      if (reqCustom && reqCustom === pathNick) return true;
      return false;
    }

    const segMatch = curPath.match(/^\/([^/?#]+)(?:[/?#]|$)/);
    if (segMatch) {
      const firstSeg = safeDecodeUriComponent(segMatch[1]).trim().toLowerCase();
      if (!firstSeg || NON_PROFILE_FIRST_SEGMENTS.has(firstSeg)) return false;
      if (/^\d{5,}$/.test(firstSeg)) {
        return uid === firstSeg;
      }
      if (udomain && udomain === firstSeg) return true;
      if (reqCustom && reqCustom === firstSeg) return true;
      if (uname && uname === firstSeg && !reqUid) return true;
      return false;
    }

    return false;
  }

  function scheduleIdleTask(fn) {
    if (typeof window.requestIdleCallback === "function") {
      window.requestIdleCallback(() => {
        try { fn(); } catch (_) {}
      }, { timeout: 300 });
    } else {
      setTimeout(() => {
        try { fn(); } catch (_) {}
      }, 0);
    }
  }

  function syncLoginUidAttr() {
    if (window.$CONFIG && window.$CONFIG.uid) {
      const uid = String(window.$CONFIG.uid).trim();
      if (/^\d{5,}$/.test(uid) && document.documentElement.getAttribute("data-wbr-login-uid") !== uid) {
        document.documentElement.setAttribute("data-wbr-login-uid", uid);
      }
    }
  }

  function readCookieValue(name) {
    try {
      const m = String(document.cookie || "").match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
      return m ? decodeURIComponent(m[1]) : "";
    } catch (_) {
      return "";
    }
  }

  function validateSameOriginWeiboUrl(rawUrl) {
    try {
      // s.weibo.com cannot same-origin fetch weibo.com/ajax/* (browser CORS blocks it
      // and s.weibo.com/ajax/* returns 404). Only weibo.com / www.weibo.com main-site tabs may proxy /ajax/*.
      if (isSearchOrigin() || !isMainSiteOrigin()) return "";
      const currentOrigin = String((window.location && window.location.origin) || "").toLowerCase();
      const baseOrigin =
        currentOrigin === "https://www.weibo.com" || currentOrigin === "https://weibo.com"
          ? currentOrigin
          : "https://weibo.com";
      const parsed = new URL(String(rawUrl || ""), baseOrigin);
      if (parsed.origin !== "https://weibo.com" && parsed.origin !== "https://www.weibo.com") return "";
      if (!parsed.pathname.startsWith("/ajax/") && parsed.pathname !== "/") return "";
      // Rewrite to the active tab's exact origin so www.weibo.com tabs issue strict same-origin requests.
      return new URL(`${parsed.pathname}${parsed.search}${parsed.hash}`, baseOrigin).toString();
    } catch (_) {
      return "";
    }
  }

  function readConfigAccount() {
    const cfg = window.$CONFIG || {};
    const user = cfg.user && typeof cfg.user === "object" ? cfg.user : {};
    const uid = String(cfg.uid || user.idstr || user.id || document.documentElement.getAttribute("data-wbr-login-uid") || "").trim();
    const screenName = String(user.screen_name || cfg.nick || cfg.screen_name || "").trim();
    return {
      uid: /^\d{5,}$/.test(uid) ? uid : "",
      screenName
    };
  }

  function resetCapturedCommentsIfNavigated() {
    handleRouteMaybeChanged();
  }

  window.addEventListener("message", async (ev) => {
    if (ev.source !== window || !ev.data || ev.data.source !== "wbr-content") return;
    const msg = ev.data;
    if (msg.type === "WBR_PAGE_SET_ENABLED") {
      bridgeEnabled = msg.enabled !== false;
      return;
    }

    if (msg.type === "WBR_PAGE_STAMP_VISIBLE") {
      if (bridgeEnabled) {
        try { stampVisibleDom(); } catch (_) {}
      }
      window.postMessage(
        {
          source: "wbr-main",
          type: "WBR_PAGE_STAMP_VISIBLE_RESULT",
          requestId: msg.requestId,
          ok: true
        },
        "*"
      );
      return;
    }

    if (msg.type === "WBR_PAGE_GET_ACCOUNT") {
      syncLoginUidAttr();
      let acc = readConfigAccount();
      // s.weibo.com is teapot-sensitive: never issue an extra active request
      // from passive bridge handlers there; only report local $CONFIG/cookie state.
      if (!acc.uid && rawFetch && !isSearchOrigin() && isMainSiteOrigin()) {
        try {
          const cfgResp = await rawFetch(getSameOriginConfigUrl(), {
            method: "GET",
            credentials: "include",
            headers: {
              Accept: "application/json, text/plain, */*",
              "X-Requested-With": "XMLHttpRequest"
            }
          });
          if (cfgResp && cfgResp.ok) {
            const cfgData = await cfgResp.json().catch(() => null);
            const cfgUid = String((cfgData && cfgData.data && cfgData.data.uid) || (cfgData && cfgData.uid) || "").trim();
            if (/^\d{5,}$/.test(cfgUid)) {
              document.documentElement.setAttribute("data-wbr-login-uid", cfgUid);
              acc = {
                uid: cfgUid,
                screenName: acc.screenName || String((cfgData && cfgData.data && cfgData.data.screen_name) || "").trim()
              };
            }
          }
        } catch (_) {}
      }
      window.postMessage(
        {
          source: "wbr-main",
          type: "WBR_PAGE_GET_ACCOUNT_RESULT",
          requestId: msg.requestId,
          ok: true,
          uid: acc.uid,
          screenName: acc.screenName,
          xsrfToken: readCookieValue("XSRF-TOKEN")
        },
        "*"
      );
      return;
    }

    if (msg.type === "WBR_PAGE_GET_XSRF") {
      let xsrf = readCookieValue("XSRF-TOKEN");
      if (!xsrf && rawFetch && !isSearchOrigin() && isMainSiteOrigin()) {
        try {
          await rawFetch(getSameOriginConfigUrl(), {
            method: "GET",
            credentials: "include",
            headers: {
              Accept: "application/json, text/plain, */*",
              "X-Requested-With": "XMLHttpRequest"
            }
          });
          xsrf = readCookieValue("XSRF-TOKEN");
        } catch (_) {}
      }
      window.postMessage(
        {
          source: "wbr-main",
          type: "WBR_PAGE_GET_XSRF_RESULT",
          requestId: msg.requestId,
          ok: Boolean(xsrf),
          xsrfToken: xsrf || ""
        },
        "*"
      );
      return;
    }

    if (msg.type === "WBR_PAGE_GET_CAPTURED_COMMENTS") {
      resetCapturedCommentsIfNavigated();
      window.postMessage(
        {
          source: "wbr-main",
          type: "WBR_PAGE_GET_CAPTURED_COMMENTS_RESULT",
          requestId: msg.requestId,
          ok: true,
          comments: Array.from(capturedCommentsByKey.values())
        },
        "*"
      );
      return;
    }

    if (msg.type === "WBR_PAGE_FETCH") {
      const targetUrl = validateSameOriginWeiboUrl(msg.url);
      if (!targetUrl || !rawFetch) {
        window.postMessage(
          {
            source: "wbr-main",
            type: "WBR_PAGE_FETCH_RESULT",
            requestId: msg.requestId,
            ok: false,
            error: "Invalid same-origin Weibo URL"
          },
          "*"
        );
        return;
      }

      const timeoutMs = Math.max(2000, Math.min(20000, Number(msg.timeoutMs) || 7500));
      const controller = typeof AbortController === "function" ? new AbortController() : null;
      let aborted = false;
      const fetchTimer = setTimeout(() => {
        aborted = true;
        if (controller) {
          try { controller.abort(); } catch (_) {}
        }
      }, timeoutMs);

      try {
        const method = String(msg.method || "GET").toUpperCase();
        const headers = {
          Accept: "application/json, text/plain, */*",
          "X-Requested-With": "XMLHttpRequest",
          ...(msg.headers && typeof msg.headers === "object" ? msg.headers : {})
        };
        delete headers.Referer;
        delete headers.referer;
        let xsrf = readCookieValue("XSRF-TOKEN");
        if (!xsrf && !headers["X-XSRF-TOKEN"] && method !== "GET" && method !== "HEAD" && rawFetch && isMainSiteOrigin()) {
          try {
            await rawFetch(getSameOriginConfigUrl(), {
              method: "GET",
              credentials: "include",
              headers: {
                Accept: "application/json, text/plain, */*",
                "X-Requested-With": "XMLHttpRequest"
              }
            });
            xsrf = readCookieValue("XSRF-TOKEN");
          } catch (_) {}
        }
        if (xsrf && !headers["X-XSRF-TOKEN"]) {
          headers["X-XSRF-TOKEN"] = xsrf;
        }
        const fetchOpts = {
          method,
          credentials: "include",
          headers,
          ...(controller ? { signal: controller.signal } : {})
        };
        if (method !== "GET" && method !== "HEAD" && msg.body !== undefined) {
          if (!headers["Content-Type"]) {
            headers["Content-Type"] = "application/json;charset=UTF-8";
          }
          fetchOpts.body = typeof msg.body === "string" ? msg.body : JSON.stringify(msg.body);
        }
        const resp = await rawFetch(targetUrl, fetchOpts);
        const text = await resp.text();
        if (bridgeEnabled && resp.ok && targetUrl.includes("/ajax/user/popcard/get")) {
          handlePayloadText(text, targetUrl);
        }
        window.postMessage(
          {
            source: "wbr-main",
            type: "WBR_PAGE_FETCH_RESULT",
            requestId: msg.requestId,
            ok: true,
            status: resp.status,
            httpOk: resp.ok,
            text,
            xsrfToken: readCookieValue("XSRF-TOKEN")
          },
          "*"
        );
      } catch (err) {
        const errMsg = aborted || (err && err.name === "AbortError")
          ? "请求超时，请重试"
          : (err && err.message ? err.message : "Page fetch failed");
        window.postMessage(
          {
            source: "wbr-main",
            type: "WBR_PAGE_FETCH_RESULT",
            requestId: msg.requestId,
            ok: false,
            error: errMsg
          },
          "*"
        );
      } finally {
        clearTimeout(fetchTimer);
      }
    }
  });

  function parseCountValue(raw) {
    if (raw === null || raw === undefined) return undefined;
    if (typeof raw === "number") {
      return Number.isFinite(raw) && raw >= 0 ? Math.round(raw) : undefined;
    }
    if (typeof raw !== "string") return undefined;
    const cleaned = raw.trim().replace(/[,，\s]+/g, "").replace(/\+$/, "");
    if (!cleaned) return undefined;
    const m = cleaned.match(/^(\d+(?:\.\d+)?)(亿|万|千|百|[kKwWmMbB])?$/);
    if (!m) return undefined;
    const num = Number(m[1]);
    if (!Number.isFinite(num) || num < 0) return undefined;
    const unit = m[2] || "";
    if (unit === "亿") return Math.round(num * 1e8);
    if (unit === "万" || unit === "w" || unit === "W") return Math.round(num * 1e4);
    if (unit === "千" || unit === "k" || unit === "K") return Math.round(num * 1e3);
    if (unit === "百") return Math.round(num * 1e2);
    if (unit === "m" || unit === "M") return Math.round(num * 1e6);
    if (unit === "b" || unit === "B") return Math.round(num * 1e9);
    return Math.round(num);
  }

  function parseWeiboCount(rawNum, rawStr) {
    const n1 = parseCountValue(rawNum);
    const n2 = parseCountValue(rawStr);
    if (n1 !== undefined && n1 > 0) return n1;
    if (n2 !== undefined) return n2;
    if (n1 !== undefined) return n1;
    return undefined;
  }

  function parseOptionalBoolean(val) {
    if (typeof val === "boolean") return val;
    if (val === 1 || val === "1" || val === "true") return true;
    if (val === 0 || val === "0" || val === "false") return false;
    return undefined;
  }

  function parseOptionalInt(val) {
    if (typeof val === "number" && Number.isFinite(val)) return Math.trunc(val);
    if (typeof val === "string" && /^-?\d+$/.test(val.trim())) return Number(val.trim());
    return undefined;
  }

  function extractPopcardUser(parsed) {
    if (!parsed || typeof parsed !== "object") return null;
    if (parsed.ok !== 1 && parsed.ok !== true) return null;
    const data = parsed.data;
    if (!data || typeof data !== "object") return null;
    const raw = data.user && typeof data.user === "object" ? data.user : data;
    const uid = String(raw.idstr || raw.id || "").trim();
    const screenName = String(raw.screen_name || raw.name || "").trim();
    if (!/^\d{5,}$/.test(uid) && !screenName) return null;
    return raw;
  }

  function buildProfileHintFromMeta(meta) {
    if (!meta || typeof meta !== "object") return undefined;
    const hint = {};
    if (typeof meta.viewerFollowing === "boolean") hint.viewerFollowing = meta.viewerFollowing;
    if (typeof meta.verifiedType === "number") hint.verifiedType = meta.verifiedType;
    if (typeof meta.friendsCount === "number") hint.friendsCount = meta.friendsCount;
    if (typeof meta.followersCount === "number") hint.followersCount = meta.followersCount;
    return Object.keys(hint).length > 0 ? hint : undefined;
  }

  function recordUser(u) {
    if (!u || typeof u !== "object") return;
    const uid = String(u.idstr || u.id || u.uid || "").trim();
    const screenName = String(u.screen_name || u.name || u.screenName || "").trim();
    if (!/^\d{5,}$/.test(uid)) return;
    if (screenName) {
      nameToUid.set(screenName.toLowerCase(), { uid, screenName });
      uidToName.set(uid, screenName);
    }

    const prev = uidToMeta.get(uid) || { uid };
    const parsedFollowers = parseWeiboCount(
      u.followers_count !== undefined ? u.followers_count : u.followersCount,
      u.followers_count_str
    );
    const parsedFriends = parseWeiboCount(
      u.friends_count !== undefined ? u.friends_count : u.friendsCount,
      u.friends_count_str
    );
    const parsedFollowing = parseOptionalBoolean(
      u.following !== undefined ? u.following : u.viewerFollowing
    );
    const parsedFollowViewer = parseOptionalBoolean(
      u.follow_me !== undefined ? u.follow_me : u.followViewer
    );
    const parsedVerifiedType = parseOptionalInt(
      u.verified_type !== undefined ? u.verified_type : u.verifiedType
    );
    const next = {
      uid,
      screenName: screenName || prev.screenName || "",
      followersCount: parsedFollowers !== undefined ? parsedFollowers : prev.followersCount,
      friendsCount: parsedFriends !== undefined ? parsedFriends : prev.friendsCount,
      viewerFollowing: parsedFollowing !== undefined ? parsedFollowing : prev.viewerFollowing,
      followViewer: parsedFollowViewer !== undefined ? parsedFollowViewer : prev.followViewer,
      verifiedType: parsedVerifiedType !== undefined ? parsedVerifiedType : prev.verifiedType
    };
    if (!uidToMeta.has(uid) && uidToMeta.size >= MAX_UID_META) {
      const oldestKey = uidToMeta.keys().next().value;
      if (oldestKey !== undefined) uidToMeta.delete(oldestKey);
    }
    uidToMeta.set(uid, next);
  }

  function recordCommentItem(c) {
    if (!c || typeof c !== "object") return;
    const userObj = c.user || (c.idstr && c.screen_name ? c : null);
    if (!userObj) return;
    recordUser(userObj);
    const uid = String(userObj.idstr || userObj.id || "").trim();
    const screenName = String(userObj.screen_name || userObj.name || "").trim();
    if (/^\d{5,}$/.test(uid) && !capturedCommentsByKey.has(uid) && capturedCommentsByKey.size < MAX_CAPTURED_COMMENTS) {
      const snippet = String(c.text_raw || c.text || "")
        .replace(/<[^>]+>/g, "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 80);
      const profileHint = buildProfileHintFromMeta(uidToMeta.get(uid));
      capturedCommentsByKey.set(uid, { uid, screenName, snippet, profileHint });
    }
    if (Array.isArray(c.comments)) {
      for (const sub of c.comments) {
        recordCommentItem(sub);
      }
    }
  }

  function walkAndCollectUsers(obj, depth = 0) {
    if (!obj || typeof obj !== "object" || depth > 5) return;
    if (Array.isArray(obj)) {
      for (let i = 0; i < obj.length; i += 1) {
        walkAndCollectUsers(obj[i], depth + 1);
      }
      return;
    }
    if ((obj.idstr || obj.id) && (obj.screen_name || obj.name)) {
      recordUser(obj);
    }
    if (obj.user && typeof obj.user === "object") {
      recordUser(obj.user);
    }
    if (obj.from_user && typeof obj.from_user === "object") {
      recordUser(obj.from_user);
    }
    if (obj.retweeted_status && typeof obj.retweeted_status === "object") {
      walkAndCollectUsers(obj.retweeted_status, depth + 1);
    }
    if (Array.isArray(obj.comments)) {
      walkAndCollectUsers(obj.comments, depth + 1);
    }
    if (Array.isArray(obj.statuses)) {
      walkAndCollectUsers(obj.statuses, depth + 1);
    }
    if (Array.isArray(obj.list)) {
      walkAndCollectUsers(obj.list, depth + 1);
    }
    if (Array.isArray(obj.users)) {
      walkAndCollectUsers(obj.users, depth + 1);
    }
    if (obj.data && typeof obj.data === "object") {
      walkAndCollectUsers(obj.data, depth + 1);
    }
  }

  const WATCH_APIS = [
    "/ajax/statuses/buildComments",
    "/ajax/statuses/repostTimeline",
    "/ajax/statuses/show",
    "/ajax/statuses/mymblog",
    "/ajax/feed/friendstimeline",
    "/ajax/feed/groupstimeline",
    "/ajax/feed/hottimeline",
    "/ajax/profile/info",
    "/ajax/profile/side",
    "/ajax/user/popcard/get",
    "/ajax/friendships/friends",
    "/ajax/search"
  ];

  function shouldInspectUrl(url) {
    if (typeof url !== "string") return false;
    return WATCH_APIS.some((p) => url.includes(p));
  }

  function handlePayloadText(text, url = "") {
    if (!bridgeEnabled) return;
    if (!text || typeof text !== "string" || text.length > 524288) return;
    if (!text.includes('"user"') && !text.includes('"screen_name"') && !text.includes('"idstr"')) return;
    handleRouteMaybeChanged();
    const scheduledPath = window.location ? (window.location.pathname || "") : "";
    scheduleIdleTask(() => {
      if (!bridgeEnabled) return;
      handleRouteMaybeChanged();
      try {
        const parsed = JSON.parse(text);
        walkAndCollectUsers(parsed, 0);
        if (url.includes("/ajax/statuses/buildComments") && parsed && Array.isArray(parsed.data)) {
          resetCapturedCommentsIfNavigated();
          for (const c of parsed.data) {
            recordCommentItem(c);
          }
        }
        if (url.includes("/ajax/statuses/repostTimeline") && parsed) {
          const list = Array.isArray(parsed.data)
            ? parsed.data
            : (parsed.data && Array.isArray(parsed.data.data) ? parsed.data.data : []);
          if (list.length > 0) {
            resetCapturedCommentsIfNavigated();
            for (const item of list) {
              recordCommentItem(item);
            }
          }
        }
        if (url.includes("/ajax/user/popcard/get")) {
          const popUser = extractPopcardUser(parsed);
          if (popUser) {
            recordUser(popUser);
            setTimeout(() => {
              try {
                stampUserCardPopovers();
                syncAnchorsForUser(popUser);
                window.postMessage({ source: "wbr-main", type: "WBR_PAGE_USER_CARD_READY" }, "*");
              } catch (_) {}
            }, 40);
          }
        }
        if (url.includes("/ajax/profile/info") && parsed && parsed.data && parsed.data.user) {
          const u = parsed.data.user;
          const uid = String(u.idstr || u.id || "").trim();
          const uname = String(u.screen_name || "").trim();
          const curPath = window.location ? (window.location.pathname || "") : "";
          if (curPath === scheduledPath && doesProfileInfoMatchCurrentRoute(url, u, curPath)) {
            document.documentElement.setAttribute("data-wbr-profile-uid", uid);
            if (uname) {
              document.documentElement.setAttribute("data-wbr-profile-uname", uname);
            } else {
              document.documentElement.removeAttribute("data-wbr-profile-uname");
            }
            document.documentElement.setAttribute("data-wbr-profile-route", curPath);
          }
          setTimeout(() => {
            try {
              stampUserCardPopovers();
              window.postMessage({ source: "wbr-main", type: "WBR_PAGE_USER_CARD_READY" }, "*");
            } catch (_) {}
          }, 40);
        }
      } catch (_) {}
    });
  }

  // Passive XHR observer
  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (_method, url) {
    this.__wbrUrl = typeof url === "string" ? url : "";
    return origOpen.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function () {
    if (bridgeEnabled && shouldInspectUrl(this.__wbrUrl)) {
      const reqUrl = this.__wbrUrl;
      this.addEventListener("load", () => {
        if (bridgeEnabled && typeof this.responseText === "string") {
          handlePayloadText(this.responseText, reqUrl);
        }
      });
    }
    return origSend.apply(this, arguments);
  };

  // Passive Fetch observer
  if (typeof window.fetch === "function") {
    const origFetch = window.fetch;
    window.fetch = function (input) {
      const url = typeof input === "string" ? input : (input && input.url) || "";
      const p = origFetch.apply(this, arguments);
      if (bridgeEnabled && shouldInspectUrl(url)) {
        p.then((resp) => {
          if (bridgeEnabled && resp && typeof resp.clone === "function") {
            resp.clone().text().then((txt) => handlePayloadText(txt, url)).catch(() => {});
          }
        }).catch(() => {});
      }
      return p;
    };
  }

  function pickVueUserObject(bag) {
    if (!bag || typeof bag !== "object") return null;
    if (bag.commentData && bag.commentData.user) return bag.commentData.user;
    if (bag.data && bag.data.user) return bag.data.user;
    if (bag.item && bag.item.user) return bag.item.user;
    if (bag.userInfo && (bag.userInfo.idstr || bag.userInfo.id || bag.userInfo.screen_name)) return bag.userInfo;
    if (bag.cardInfo && (bag.cardInfo.idstr || bag.cardInfo.id || bag.cardInfo.screen_name)) return bag.cardInfo;
    if (bag.cardData && (bag.cardData.idstr || bag.cardData.id || bag.cardData.screen_name)) return bag.cardData;
    if (bag.info && (bag.info.idstr || bag.info.id || bag.info.screen_name)) return bag.info;
    if (bag.card && (bag.card.idstr || bag.card.id || bag.card.screen_name)) return bag.card;
    if (bag.userData && (bag.userData.idstr || bag.userData.id || bag.userData.screen_name)) return bag.userData;
    if (bag.user && (bag.user.idstr || bag.user.id || bag.user.screen_name)) return bag.user;
    if (bag.data && bag.data.idstr && bag.data.screen_name) return bag.data;
    if (bag.item && bag.item.idstr && bag.item.screen_name) return bag.item;
    return null;
  }

  function extractVueUserFromEl(el) {
    let cur = el;
    for (let step = 0; step < 5 && cur; step += 1) {
      try {
        const comp = cur.__vueParentComponent;
        if (comp) {
          const fromProps = pickVueUserObject(comp.props);
          if (fromProps) return fromProps;
          const fromSetup = pickVueUserObject(comp.setupState);
          if (fromSetup) return fromSetup;
        }
      } catch (_) {}
      cur = cur.parentElement;
    }
    return null;
  }

  function isStatOrNumericText(txt) {
    const s = String(txt || "").replace(/\s+/g, " ").trim();
    if (!s) return false;
    if (/^[\d,]+(?:\.\d+)?\s*(?:[万亿千百kKwWmMbB]\+?|\+)?$/.test(s)) return true;
    if (
      /^(?:关注|粉丝|微博|转|赞|评|全部|更多|阅读|播放|获赞|粉丝数|关注数|微博数|铁粉|真爱粉|钻粉|金粉|银粉|新粉)\s*[:：]?\s*[\d,.万亿千百kKwWmMbB+]*$/i.test(
        s
      )
    ) {
      return true;
    }
    if (/^(?:微博认证|个人认证|官方认证|机构认证|V认证|认证信息|简介|IP属地)\s*[:：]?/i.test(s)) {
      return true;
    }
    return false;
  }

  function isStatAnchorHref(href) {
    const s = String(href || "");
    return (
      s.includes("bigFans") ||
      s.includes("page.star.weibo.com") ||
      s.includes("vip.weibo") ||
      s.includes("/u/page/follow") ||
      s.includes("/u/page/fans") ||
      /[?&](?:tabtype|tabid|relate)=(?:follow|fans)\b/i.test(s)
    );
  }

  function extractCleanAnchorText(a) {
    if (!a) return "";
    if (isStatAnchorHref(a.getAttribute("href"))) return "";
    const titleRaw = String(a.getAttribute("title") || "").replace(/^@/, "").trim();
    if (titleRaw && !isStatOrNumericText(titleRaw)) {
      return titleRaw;
    }
    let raw = "";
    if (a.children && a.children.length > 0 && typeof a.cloneNode === "function" && typeof a.querySelectorAll === "function") {
      const clone = a.cloneNode(true);
      for (const noise of clone.querySelectorAll(
        '.woo-badge, [class*="woo-badge"], [class*="fans" i], [class*="medal" i], [class*="woo-tag"], [class*="Mute" i], [data-wbr-badge], [data-wbr-self-badge], [data-wbr-muted-badge], .wbr-profile-inline-btn, .wbr-hover-check-btn, button, svg, img'
      )) {
        if (noise && typeof noise.remove === "function") noise.remove();
      }
      raw = String(clone.textContent || "");
    } else {
      raw = String(a.textContent || "");
    }
    raw = raw.replace(/^@/, "").trim();
    if (!raw || isStatOrNumericText(raw)) return "";
    return raw;
  }

  function extractAnchorUid(a) {
    if (!a) return "";
    const href = String(a.getAttribute("href") || "");
    if (isStatAnchorHref(href)) return "";
    const mHref =
      href.match(/\/u\/(\d{5,})/) ||
      href.match(/^(?:https?:)?\/\/(?:(?:www|s)\.)?weibo\.com\/(\d{5,})(?:[/?#]|$)/) ||
      href.match(/^\/(\d{5,})(?:[?#]|$)/);
    if (mHref) return mHref[1];
    const uc = String(a.getAttribute("usercard") || "");
    const mUc = uc.match(/(?:^|&)id=(\d{5,})/) || uc.match(/^(\d{5,})$/);
    return mUc ? mUc[1] : "";
  }

  function syncAnchorEl(a) {
    if (!a) return;
    const href = a.getAttribute("href") || "";
    if (isStatAnchorHref(href)) return;
    const text = extractCleanAnchorText(a);
    const oldUname = String(a.getAttribute("data-wbr-uname") || "").trim();
    const oldUid = String(a.getAttribute("data-wbr-uid") || "").trim();
    const directUid = extractAnchorUid(a);
    if (
      (text && oldUname && text.toLowerCase() !== oldUname.toLowerCase()) ||
      (directUid && oldUid && oldUid !== directUid)
    ) {
      clearWbrUserAttrs(a);
    }
    if (directUid) {
      const stored = uidToMeta.get(directUid);
      stampEl(a, {
        ...(stored || {}),
        uid: directUid,
        screenName: text || (stored && stored.screenName) || ""
      });
      return;
    }
    if (text) {
      const hit = nameToUid.get(text.toLowerCase());
      if (hit) {
        stampEl(a, hit);
      }
    }
  }

  function syncVueUserToEl(el, vueUser) {
    if (!el || !vueUser) return;
    const vUid = String(vueUser.uid || vueUser.idstr || vueUser.id || "").trim();
    const vName = String(vueUser.screenName || vueUser.screen_name || vueUser.name || "").trim();
    const oldUname = String(el.getAttribute("data-wbr-uname") || "").trim();
    if (!/^\d{5,}$/.test(vUid)) {
      clearWbrUserAttrs(el);
      if (vName) el.setAttribute("data-wbr-uname", vName);
      return;
    }
    if (oldUname && vName && oldUname.toLowerCase() !== vName.toLowerCase()) {
      clearWbrUserAttrs(el);
    }
    recordUser(vueUser);
    stampEl(el, vueUser);
  }

  function stampEl(el, user) {
    if (!el || !user) return;
    const uid = String(user.uid || user.idstr || user.id || "").trim();
    const storedMeta = /^\d{5,}$/.test(uid) ? uidToMeta.get(uid) : null;
    const uname = String(
      user.screenName || user.screen_name || user.name || (storedMeta && storedMeta.screenName) || ""
    ).trim();
    const prevUid = String(el.getAttribute("data-wbr-uid") || "").trim();
    const prevUname = String(el.getAttribute("data-wbr-uname") || "").trim();
    const identityChanged =
      (/^\d{5,}$/.test(uid) && prevUid && prevUid !== uid) ||
      (uname && prevUname && prevUname.toLowerCase() !== uname.toLowerCase());
    if (identityChanged) {
      clearWbrUserAttrs(el);
    }
    // Always update when Vue recycles the DOM element to a different user
    if (/^\d{5,}$/.test(uid) && el.getAttribute("data-wbr-uid") !== uid) {
      el.setAttribute("data-wbr-uid", uid);
    }
    if (uname && el.getAttribute("data-wbr-uname") !== uname) {
      el.setAttribute("data-wbr-uname", uname);
    }

    const directFollowing = parseOptionalBoolean(
      user.following !== undefined ? user.following : user.viewerFollowing
    );
    const viewerFollowing = directFollowing !== undefined
      ? directFollowing
      : (storedMeta && typeof storedMeta.viewerFollowing === "boolean" ? storedMeta.viewerFollowing : undefined);
    const directVType = parseOptionalInt(
      user.verified_type !== undefined ? user.verified_type : user.verifiedType
    );
    const verifiedType = directVType !== undefined
      ? directVType
      : (storedMeta && typeof storedMeta.verifiedType === "number" ? storedMeta.verifiedType : undefined);
    const directFriends = parseWeiboCount(
      user.friends_count !== undefined ? user.friends_count : user.friendsCount,
      user.friends_count_str
    );
    const friendsCount = directFriends !== undefined
      ? directFriends
      : (storedMeta && typeof storedMeta.friendsCount === "number" ? storedMeta.friendsCount : undefined);
    const directFollowers = parseWeiboCount(
      user.followers_count !== undefined ? user.followers_count : user.followersCount,
      user.followers_count_str
    );
    const followersCount = directFollowers !== undefined
      ? directFollowers
      : (storedMeta && typeof storedMeta.followersCount === "number" ? storedMeta.followersCount : undefined);

    if (typeof viewerFollowing === "boolean") {
      const v = viewerFollowing ? "1" : "0";
      if (el.getAttribute("data-wbr-ufollowing") !== v) el.setAttribute("data-wbr-ufollowing", v);
    }
    if (typeof verifiedType === "number") {
      const v = String(verifiedType);
      if (el.getAttribute("data-wbr-uvtype") !== v) el.setAttribute("data-wbr-uvtype", v);
    }
    if (typeof friendsCount === "number") {
      const v = String(friendsCount);
      if (el.getAttribute("data-wbr-ufriends") !== v) el.setAttribute("data-wbr-ufriends", v);
    }
    if (typeof followersCount === "number") {
      const v = String(followersCount);
      if (el.getAttribute("data-wbr-ufollowers") !== v) el.setAttribute("data-wbr-ufollowers", v);
    }
  }

  function stampFeedCard(card) {
    if (!card) return;
    const comp = card.__vueParentComponent;
    if (comp && comp.props && comp.props.data) {
      const d = comp.props.data;
      if (d.user) {
        syncVueUserToEl(card, d.user);
      }
      if (d.retweeted_status && d.retweeted_status.user) {
        const reBox = card.querySelector('.retweet, [class*="_retweet_"], [class*="wbpro-feed-reText"], [class*="Feed_retweet"]');
        if (reBox) {
          syncVueUserToEl(reBox, d.retweeted_status.user);
        } else {
          recordUser(d.retweeted_status.user);
        }
      }
    } else {
      const vueUser = extractVueUserFromEl(card);
      if (vueUser) {
        syncVueUserToEl(card, vueUser);
      }
    }
  }

  function stampVisibleDom() {
    handleRouteMaybeChanged();
    syncLoginUidAttr();
    const vh = window.innerHeight || 900;
    const isNearViewport = (el) => {
      try {
        const rect = el.getBoundingClientRect();
        return rect.bottom >= -vh * 1.2 && rect.top <= vh * 2.2;
      } catch (_) {
        return true;
      }
    };

    const comments = document.querySelectorAll(".wbpro-list");
    for (const row of comments) {
      if (!isNearViewport(row)) continue;
      const vueUser = extractVueUserFromEl(row);
      if (vueUser) {
        syncVueUserToEl(row, vueUser);
      }
      const subItems = row.querySelectorAll(".list2 > .item2");
      for (const sub of subItems) {
        const subVueUser = extractVueUserFromEl(sub);
        if (subVueUser) {
          syncVueUserToEl(sub, subVueUser);
        }
      }
    }

    const feeds = document.querySelectorAll(`article, [class*="Feed_wrap"], ${SEARCH_CARD_SELECTOR}`);
    for (const card of feeds) {
      if (!isNearViewport(card)) continue;
      stampFeedCard(card);
    }

    const genericItems = document.querySelectorAll('.vue-recycle-scroller__item-view, .wbpro-scroller-item, [class*="UserCard"], [class*="Repost"], [class*="_user_"]');
    for (const item of genericItems) {
      if (!isNearViewport(item)) continue;
      const vueUser = extractVueUserFromEl(item);
      if (vueUser) {
        syncVueUserToEl(item, vueUser);
      }
    }

    stampUserCardPopovers();

    const anchors = document.querySelectorAll(USER_ANCHOR_SELECTOR);
    for (const a of anchors) {
      if (!isNearViewport(a)) continue;
      syncAnchorEl(a);
    }

    const profileHeader =
      document.querySelector('[class*="ProfileHeader"], [data-wbr-profile-header]') ||
      (() => {
        const nameEl = document.querySelector(
          'main [class*="_box1_"] [class*="_name_"], main [class*="_name_"][class*="_1yc79"], main [class*="_h3_"] [class*="_name_"]'
        );
        if (!nameEl) return null;
        return nameEl.closest(".woo-panel-main") || nameEl.closest('[class*="_box1_"]') || nameEl;
      })();
    if (profileHeader) {
      const curPath = window.location ? (window.location.pathname || "") : "";
      const vueUser = extractVueUserFromEl(profileHeader);
      if (vueUser) {
        const vUid = String(vueUser.uid || vueUser.idstr || vueUser.id || "").trim();
        const vName = String(vueUser.screenName || vueUser.screen_name || vueUser.name || "").trim();
        if (!/^\d{5,}$/.test(vUid) || !doesProfileInfoMatchCurrentRoute("", vueUser, curPath)) {
          clearWbrUserAttrs(profileHeader);
        } else {
          recordUser(vueUser);
          stampEl(profileHeader, vueUser);
          document.documentElement.setAttribute("data-wbr-profile-uid", vUid);
          if (vName) {
            document.documentElement.setAttribute("data-wbr-profile-uname", vName);
          } else {
            document.documentElement.removeAttribute("data-wbr-profile-uname");
          }
          document.documentElement.setAttribute("data-wbr-profile-route", curPath);
        }
      }
    }
  }

  function syncAnchorsForUser(user) {
    if (!user || typeof user !== "object") return;
    const targetUid = String(user.idstr || user.id || user.uid || "").trim();
    const targetName = String(user.screen_name || user.name || user.screenName || "").trim().toLowerCase();
    if (!/^\d{5,}$/.test(targetUid) && !targetName) return;
    const anchors = document.querySelectorAll(USER_ANCHOR_SELECTOR);
    for (const a of anchors) {
      const aUid = extractAnchorUid(a) || String(a.getAttribute("data-wbr-uid") || "").trim();
      if (targetUid && aUid && aUid === targetUid) {
        syncAnchorEl(a);
        continue;
      }
      if (targetName) {
        const txt = extractCleanAnchorText(a).toLowerCase();
        if (txt && txt === targetName) {
          syncAnchorEl(a);
        }
      }
    }
  }

  function stampUserCardPopovers() {
    const cards = document.querySelectorAll(
      '.woo-pop-main, .woo-pop-wrap-main, .woo-popper, [class*="UserCard"], [class*="userCard" i], [class*="PopCard" i], [class*="user_card" i], [class*="UserPop" i], [role="tooltip"]'
    );
    for (const card of cards) {
      const vueUser = extractVueUserFromEl(card);
      if (vueUser) {
        syncVueUserToEl(card, vueUser);
      }
      const links = card.querySelectorAll('a[href], a[usercard]');
      for (const a of links) {
        const href = String(a.getAttribute("href") || "");
        if (extractAnchorUid(a) || href.includes("/n/") || a.hasAttribute("usercard")) {
          syncAnchorEl(a);
        }
      }
    }
  }

  let lastHoverTarget = null;
  function onPointerOver(ev) {
    if (!bridgeEnabled) return;
    handleRouteMaybeChanged();
    const rawTarget = ev && ev.target;
    if (!rawTarget || rawTarget.nodeType !== 1) return;
    if (rawTarget === lastHoverTarget) return;
    lastHoverTarget = rawTarget;

    let a = rawTarget.closest ? rawTarget.closest(USER_ANCHOR_SELECTOR) : null;
    if (a && isStatAnchorHref(a.getAttribute("href"))) {
      a = null;
    }
    if (!a && rawTarget.closest) {
      const badgeHost = rawTarget.closest('a[href*="bigFans"], a[href*="page.star.weibo.com"], [class*="fans" i], .woo-badge');
      if (badgeHost) {
        let cur = badgeHost.previousSibling;
        let steps = 0;
        while (cur && steps < 4) {
          if (cur.nodeType === 3) {
            if (String(cur.textContent || "").trim()) break;
          } else if (cur.nodeType === 1) {
            if (cur.matches && cur.matches(USER_ANCHOR_SELECTOR)) {
              const h = cur.getAttribute("href") || "";
              if (!h.includes("bigFans") && !h.includes("page.star.weibo.com")) {
                a = cur;
                break;
              }
            }
          }
          cur = cur.previousSibling;
          steps += 1;
        }
      }
    }
    if (a) {
      syncAnchorEl(a);
    }

    const sub = rawTarget.closest
      ? rawTarget.closest('.wbpro-list .list2 > .item2, .wbpro-list, .retweet, [class*="_retweet_"], [class*="Feed_retweet"], .vue-recycle-scroller__item-view, .wbpro-scroller-item, [class*="UserCard"], [class*="Repost"], [class*="_user_"]')
      : null;
    if (sub) {
      const vueUser = extractVueUserFromEl(sub);
      if (vueUser) {
        syncVueUserToEl(sub, vueUser);
      }
    }

    const card = rawTarget.closest ? rawTarget.closest(`article, [class*="Feed_wrap"], ${SEARCH_CARD_SELECTOR}`) : null;
    if (card) {
      stampFeedCard(card);
    }
  }

  document.addEventListener("pointerover", onPointerOver, { capture: true, passive: true });
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", syncLoginUidAttr, { once: true });
  } else {
    syncLoginUidAttr();
  }
})();
