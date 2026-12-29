const { useState, useEffect, useLayoutEffect, useRef, useCallback } = React;
const {
  Users,
  MapPin,
  Shield,
  Send,
  Eye,
  EyeOff,
  Link2,
  QrCode,
  Search,
  X,
  Trash2,
  UserMinus,
  Crown,
  LogIn,
  Plus,
  Copy,
  Check,
  MessageSquare,
  ChevronLeft,
  Ban,
  Key,
  LogOut,
  MoreVertical,
  CornerUpLeft,
  Bell,
  BellOff,
  Smile,
  Pin,
  PinOff,
  ChevronDown,
  Settings,
  Pencil,
  ImagePlus,
  BarChart3
} = lucide;
const api = {
  async post(path, body) {
    try {
      const r = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}) });
      return await r.json();
    } catch {
      return null;
    }
  },
  async get(path) {
    try {
      const r = await fetch(path);
      return await r.json();
    } catch {
      return null;
    }
  }
};
const sget = async (k) => {
  const j = await api.get("/api/get?key=" + encodeURIComponent(k));
  return j ? j.value : null;
};
const slist = async (prefix) => {
  const j = await api.get("/api/list?prefix=" + encodeURIComponent(prefix));
  return j ? j.keys : [];
};
const auth = (s, extra) => ({ key: s.key, sessionId: s.sessionId, ...extra });
const messageSend = (s, gid, text, anon, replyTo, imageId) => api.post("/api/message/send", auth(s, { gid, text, anon, replyTo, ...imageId ? { imageId } : {} }));
const imageUpload = async (s, gid, prep) => {
  try {
    const r = await fetch(`/api/image/upload?w=${prep.w}&h=${prep.h}`, { method: "POST", body: prep.blob, headers: {
      "Content-Type": prep.blob.type || "application/octet-stream",
      "X-Commons-Key": s.key,
      "X-Commons-Session": s.sessionId,
      "X-Commons-Group": gid
    } });
    return await r.json();
  } catch {
    return null;
  }
};
const messageDelete = (s, gid, msgKey) => api.post("/api/message/delete", auth(s, { gid, msgKey }));
const messageEdit = (s, gid, msgKey, text) => api.post("/api/message/edit", auth(s, { gid, msgKey, text }));
const pollCreate = (s, gid, question, options, multi, replyTo) => api.post("/api/poll/create", auth(s, { gid, question, options, multi, replyTo }));
const pollVote = (s, gid, msgKey, optionId) => api.post("/api/poll/vote", auth(s, { gid, msgKey, optionId }));
const messageReact = (s, gid, msgKey, emoji) => api.post("/api/message/react", auth(s, { gid, msgKey, emoji }));
const messageSearch = (s, gid, q) => api.post("/api/message/search", auth(s, { gid, q }));
const postCreate = (s, gid, title, text, anon) => api.post("/api/post/create", auth(s, { gid, title, text, anon }));
const postEdit = (s, gid, postKey, title, text) => api.post("/api/post/edit", auth(s, { gid, postKey, title, text }));
const postEditReply = (s, gid, postKey, replyId, text) => api.post("/api/post/editReply", auth(s, { gid, postKey, replyId, text }));
const postDelete = (s, gid, postKey) => api.post("/api/post/delete", auth(s, { gid, postKey }));
const postReply = (s, gid, postKey, text, anon) => api.post("/api/post/reply", auth(s, { gid, postKey, text, anon }));
const postDeleteReply = (s, gid, postKey, replyId) => api.post("/api/post/deleteReply", auth(s, { gid, postKey, replyId }));
const setPin = (s, gid, msgKey, on) => api.post(on ? "/api/group/pin" : "/api/group/unpin", auth(s, { gid, msgKey }));
const slistValues = async (prefix, since) => {
  const j = await api.get("/api/mget?prefix=" + encodeURIComponent(prefix) + (since ? "&since=" + since : ""));
  if (!j || !j.items) return [];
  return j.items.map(([k, v]) => ({ ...v, _key: k }));
};
const roomCache = /* @__PURE__ */ new Map();
const roomFullAt = /* @__PURE__ */ new Map();
const ROOM_FULL_MS = 2e4;
const sigOf = (list) => {
  if (!list || !list.length) return "0";
  let edits = 0;
  for (const m of list) edits = (edits * 31 + (m.updatedAt || 0)) % 2147483647;
  return list.length + ":" + list[0]._key + ":" + list[list.length - 1]._key + ":" + edits;
};
const mergeItems = (base, delta) => {
  const byKey = new Map(base.map((m) => [m._key, m]));
  for (const m of delta) byKey.set(m._key, m);
  return [...byKey.values()].sort((a, b) => a.ts - b.ts);
};
const roomCursor = (list) => list.reduce((mx, m) => Math.max(mx, m.ts || 0, m.updatedAt || 0), 0);
async function syncRoom(prefix, forceFull) {
  const cached = roomCache.get(prefix) || [];
  const full = forceFull || !cached.length || Date.now() - (roomFullAt.get(prefix) || 0) > ROOM_FULL_MS;
  const fetched = await slistValues(prefix, full ? 0 : roomCursor(cached));
  const next = (full ? fetched : mergeItems(cached, fetched)).sort((a, b) => a.ts - b.ts);
  roomCache.set(prefix, next);
  if (full) roomFullAt.set(prefix, Date.now());
  return next;
}
const live = { seq: 0, subs: /* @__PURE__ */ new Set(), src: null, session: null, gen: 0, retry: null, timer: null, again: false };
const liveFire = () => {
  for (const fn of live.subs) {
    try {
      fn();
    } catch {
    }
  }
};
const liveBump = (seq) => {
  const n = Number(seq) || 0;
  if (n === live.seq) return;
  live.seq = n;
  if (live.timer) {
    live.again = true;
    return;
  }
  liveFire();
  live.timer = setTimeout(() => {
    live.timer = null;
    if (live.again) {
      live.again = false;
      liveFire();
    }
  }, 250);
};
const liveSeqOf = (e) => {
  try {
    return JSON.parse(e.data).seq || 0;
  } catch {
    return 0;
  }
};
function liveDisconnect() {
  live.gen++;
  if (live.retry) {
    clearTimeout(live.retry);
    live.retry = null;
  }
  if (live.src) {
    try {
      live.src.close();
    } catch {
    }
    live.src = null;
  }
}
async function liveConnect(session) {
  liveDisconnect();
  live.session = session;
  if (!session || typeof window.EventSource !== "function") return;
  const gen = live.gen;
  const t = await api.post("/api/stream/ticket", { key: session.key, sessionId: session.sessionId });
  if (gen !== live.gen || !t || !t.ok || !t.ticket) return;
  try {
    const src = new window.EventSource("/api/stream?ticket=" + encodeURIComponent(t.ticket));
    src.addEventListener("hello", (e) => liveBump(liveSeqOf(e)));
    src.addEventListener("change", (e) => liveBump(liveSeqOf(e)));
    src.addEventListener("error", () => {
      if (src.readyState === 2) live.retry = setTimeout(() => liveConnect(live.session), 2e3);
    });
    live.src = src;
  } catch {
    live.src = null;
  }
}
function useLiveEvent(fn) {
  useEffect(() => {
    const run = () => {
      try {
        fn();
      } catch {
      }
    };
    live.subs.add(run);
    return () => {
      live.subs.delete(run);
    };
  }, [fn]);
}
const SK = "cc_session_v2";
const readSession = (store) => {
  try {
    return JSON.parse(store.getItem(SK)) || null;
  } catch {
    return null;
  }
};
const loadSession = () => {
  try {
    const local = readSession(localStorage);
    if (local) return local;
    const tab = readSession(sessionStorage);
    if (tab) {
      localStorage.setItem(SK, JSON.stringify(tab));
      sessionStorage.removeItem(SK);
      return tab;
    }
  } catch {
  }
  return null;
};
const saveSession = (s) => {
  const v = JSON.stringify(s);
  try {
    localStorage.setItem(SK, v);
  } catch {
    try {
      sessionStorage.setItem(SK, v);
    } catch {
    }
  }
};
const clearSession = () => {
  try {
    localStorage.removeItem(SK);
  } catch {
  }
  try {
    sessionStorage.removeItem(SK);
  } catch {
  }
};
const uid = () => Math.random().toString(36).slice(2, 10);
async function copyText(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    ta.style.top = "0";
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}
const now = () => Date.now();
const groupKey = (id) => `group:${id}`;
const msgPrefix = (g) => `msg:${g}:general:`;
const postPrefix = (g) => `post:${g}:`;
const onEnter = (fn) => (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    fn();
  }
};
const ANON_NAMES = ["Maple", "Cedar", "Willow", "Birch", "Aspen", "Sage", "Fern", "Heron", "Otter", "Robin", "Wren", "Lark"];
const anonDayFmt = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" });
const anonName = (author, gid, ts) => anonLabel((author || "x") + (gid || "") + anonDayFmt.format(new Date(ts || 0)));
const anonLabel = (seed) => {
  let h = 0;
  for (const c of String(seed)) h = h * 31 + c.charCodeAt(0) >>> 0;
  return "Anon " + ANON_NAMES[h % ANON_NAMES.length] + " " + (h % 90 + 10);
};
let _qrLibPromise = null;
function loadQRLib() {
  if (window.QRCode) return Promise.resolve(window.QRCode);
  if (_qrLibPromise) return _qrLibPromise;
  _qrLibPromise = new Promise((res, rej) => {
    const s = document.createElement("script");
    s.src = "qrcode.min.js";
    s.onload = () => res(window.QRCode);
    s.onerror = rej;
    document.head.appendChild(s);
  });
  return _qrLibPromise;
}
function QRCodeView({ text, size = 200 }) {
  const ref = useRef(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let c = false;
    loadQRLib().then((QR) => {
      if (c || !ref.current) return;
      ref.current.innerHTML = "";
      try {
        new QR(ref.current, { text, width: size, height: size, colorDark: "#0b0f14", colorLight: "#e8eef2", correctLevel: QR.CorrectLevel.M });
      } catch {
        setFailed(true);
      }
    }).catch(() => setFailed(true));
    return () => {
      c = true;
    };
  }, [text, size]);
  if (failed) return /* @__PURE__ */ React.createElement("div", { style: { width: size, fontSize: 12, color: "#7b8a96", textAlign: "center" } }, "QR unavailable \u2014 use the link below.");
  return /* @__PURE__ */ React.createElement("div", { ref, style: { borderRadius: 12, overflow: "hidden", lineHeight: 0 } });
}
function CommunityChat() {
  const [session, setSession] = useState(loadSession);
  const [view, setView] = useState(() => session ? "home" : "login");
  const [group, setGroup] = useState(null);
  const [tab, setTab] = useState("general");
  const [pendingInvite, setPendingInvite] = useState(null);
  const [kicked, setKicked] = useState(false);
  const setSess = (s) => {
    if (s) {
      saveSession(s);
    } else {
      clearSession();
    }
    setSession(s);
  };
  useEffect(() => {
    const m = (window.location.hash || "").match(/join=([A-Za-z0-9_-]+)/);
    if (m) setPendingInvite(m[1]);
  }, []);
  useEffect(() => {
    if (!session) return;
    let stop = false;
    const check = async () => {
      const r = await api.get(`/api/account/session?key=${encodeURIComponent(session.key)}&sessionId=${encodeURIComponent(session.sessionId)}`);
      if (stop || !r || r.valid !== false) return;
      const stored = loadSession();
      if (stored && stored.key === session.key && stored.sessionId !== session.sessionId) return setSess(stored);
      setKicked(true);
      setSess(null);
      setGroup(null);
      setView("login");
    };
    const t = setInterval(check, 4e3);
    check();
    return () => {
      stop = true;
      clearInterval(t);
    };
  }, [session]);
  useEffect(() => {
    liveConnect(session);
    return liveDisconnect;
  }, [session && session.key, session && session.sessionId]);
  useEffect(() => {
    const onStorage = (e) => {
      if (e.key === SK && !loadSession()) {
        setSess(null);
        setGroup(null);
        setView("login");
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);
  return /* @__PURE__ */ React.createElement("div", { style: S.root }, /* @__PURE__ */ React.createElement("style", null, CSS), view === "login" && /* @__PURE__ */ React.createElement(Login, { kicked, clearKicked: () => setKicked(false), onAuthed: (s) => {
    setSess(s);
    setView("home");
  } }), view === "home" && session && /* @__PURE__ */ React.createElement(Home, { session, pendingInvite, clearInvite: () => setPendingInvite(null), onOpen: (g) => {
    setGroup(g);
    setTab("general");
    setView("app");
  }, onLogout: () => {
    setSess(null);
    setView("login");
  } }), view === "app" && group && session && /* @__PURE__ */ React.createElement(GroupApp, { session, group, setGroup, tab, setTab, onLeave: () => {
    setGroup(null);
    setView("home");
  }, onLogout: () => {
    setSess(null);
    setGroup(null);
    setView("login");
  } }));
}
function Login({ onAuthed, kicked, clearKicked }) {
  const [mode, setMode] = useState("choose");
  const [keyInput, setKeyInput] = useState("");
  const [createdKey, setCreatedKey] = useState("");
  const [createdSession, setCreatedSession] = useState(null);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const create = async () => {
    setBusy(true);
    setErr("");
    const r = await api.post("/api/account/create", {});
    setBusy(false);
    if (r && r.key) {
      setCreatedKey(r.key);
      setCreatedSession({ key: r.key, sessionId: r.sessionId });
      setMode("created");
    } else setErr("Could not create account.");
  };
  const login = async () => {
    if (!keyInput.trim() || busy) return;
    setBusy(true);
    setErr("");
    const key = keyInput.toUpperCase().replace(/[^A-Z0-9]/g, "");
    const r = await api.post("/api/account/login", { key });
    setBusy(false);
    if (r && r.ok) onAuthed({ key, sessionId: r.sessionId });
    else setErr("That login key isn't valid for this server.");
  };
  return /* @__PURE__ */ React.createElement("div", { style: S.center }, /* @__PURE__ */ React.createElement("div", { style: S.card, className: "reveal" }, /* @__PURE__ */ React.createElement("div", { style: S.brand }, "\u25C7 Commons"), /* @__PURE__ */ React.createElement("p", { style: S.sub }, "A space for communities."), kicked && /* @__PURE__ */ React.createElement("div", { style: S.warn }, "You were logged out because your account signed in on another device."), mode === "choose" && /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement("button", { style: { ...S.primary, marginTop: 8 }, disabled: busy, onClick: create }, /* @__PURE__ */ React.createElement(Key, { size: 18 }), " Create a new account"), /* @__PURE__ */ React.createElement("button", { style: { ...S.secondaryFull, marginTop: 10 }, onClick: () => {
    setMode("haveKey");
    clearKicked();
  } }, /* @__PURE__ */ React.createElement(LogIn, { size: 18 }), " I have a login key"), err && /* @__PURE__ */ React.createElement("div", { style: S.error }, err)), mode === "haveKey" && /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement("label", { style: S.label }, "Login key"), /* @__PURE__ */ React.createElement("input", { style: { ...S.input, fontFamily: "monospace", letterSpacing: 1 }, value: keyInput, onChange: (e) => setKeyInput(e.target.value), onKeyDown: onEnter(login), placeholder: "your 16-character key" }), err && /* @__PURE__ */ React.createElement("div", { style: S.error }, err), /* @__PURE__ */ React.createElement("button", { style: { ...S.primary, marginTop: 14, opacity: keyInput.trim() ? 1 : 0.5 }, disabled: !keyInput.trim() || busy, onClick: login }, busy ? "Checking\u2026" : "Log in"), /* @__PURE__ */ React.createElement("button", { style: S.ghost, onClick: () => {
    setMode("choose");
    setErr("");
  } }, "Back")), mode === "created" && /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement("div", { style: S.warn }, "Save this login key. It's the only way back into your account, and it only works on ", /* @__PURE__ */ React.createElement("b", null, "this server"), ". We can't recover it."), /* @__PURE__ */ React.createElement("div", { style: S.keyBox }, /* @__PURE__ */ React.createElement("span", { style: { fontFamily: "monospace", fontSize: 16, letterSpacing: 1, flex: 1, wordBreak: "break-all" } }, createdKey.replace(/(.{4})/g, "$1 ").trim()), /* @__PURE__ */ React.createElement("button", { style: S.iconBtn, onClick: async () => {
    await copyText(createdKey);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  } }, copied ? /* @__PURE__ */ React.createElement(Check, { size: 16, color: "#2dd4bf" }) : /* @__PURE__ */ React.createElement(Copy, { size: 16 }))), /* @__PURE__ */ React.createElement("button", { style: { ...S.primary, marginTop: 14 }, onClick: () => onAuthed(createdSession) }, "I saved it \u2014 continue"))));
}
function Home({ session, pendingInvite, clearInvite, onOpen, onLogout }) {
  const [groups, setGroups] = useState([]);
  const [creating, setCreating] = useState(false);
  const [joining, setJoining] = useState(false);
  const [newName, setNewName] = useState("");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [inbox, setInbox] = useState({});
  const groupsSig = useRef("");
  const inboxSig = useRef("");
  const refresh = useCallback(async () => {
    const all = await slistValues("group:");
    const gs = all.filter((g) => g && g.members && g.members[session.key] && !(g.banned || []).includes(session.key));
    gs.sort((a, b) => b.createdAt - a.createdAt);
    const gsig = JSON.stringify(gs);
    if (gsig !== groupsSig.current) {
      groupsSig.current = gsig;
      setGroups(gs);
    }
    const next = {};
    await Promise.all(gs.map(async (g) => {
      const msgs = await syncRoom(msgPrefix(g.id));
      const member = g.members[session.key];
      const seen = getSeen(g.id, session.key) || member && member.joinedAt || 0;
      const unread = msgs.filter((m) => !m.system && m.author !== session.key && m.ts > seen).length;
      const last = msgs.length ? msgs[msgs.length - 1] : null;
      next[g.id] = { unread, preview: last ? previewOf(last, session.key) : "" };
    }));
    const isig = JSON.stringify(next);
    if (isig !== inboxSig.current) {
      inboxSig.current = isig;
      setInbox(next);
    }
  }, [session.key]);
  useEffect(() => {
    refresh();
    const t = setInterval(refresh, 4e3);
    return () => clearInterval(t);
  }, [refresh]);
  useLiveEvent(refresh);
  useEffect(() => {
    if (pendingInvite) setJoining(true);
  }, [pendingInvite]);
  const createGroup = async () => {
    const name = newName.trim();
    if (!name) return;
    const r = await api.post("/api/group/create", { key: session.key, sessionId: session.sessionId, name });
    if (!r || !r.ok) return;
    setCreating(false);
    setNewName("");
    refresh();
    onOpen(r.group);
  };
  return /* @__PURE__ */ React.createElement("div", { style: S.screen }, /* @__PURE__ */ React.createElement("div", { style: S.appHeader }, /* @__PURE__ */ React.createElement("div", { style: { flex: 1, fontWeight: 700, fontSize: 18 } }, "Your communities"), /* @__PURE__ */ React.createElement("button", { style: S.iconBtn, title: "Settings", onClick: () => setSettingsOpen(true) }, /* @__PURE__ */ React.createElement(Settings, { size: 19 }))), /* @__PURE__ */ React.createElement("div", { style: S.scroll }, groups.length === 0 && /* @__PURE__ */ React.createElement("div", { style: S.empty, className: "reveal" }, /* @__PURE__ */ React.createElement(Users, { size: 34, style: { opacity: 0.5 } }), /* @__PURE__ */ React.createElement("p", null, "No communities yet."), /* @__PURE__ */ React.createElement("p", { style: S.muted }, "Create one or join with an invite.")), groups.map((g) => {
    const info = inbox[g.id] || {};
    return /* @__PURE__ */ React.createElement("button", { key: g.id, "data-role": "group-card", style: S.groupCard, className: "reveal", onClick: () => onOpen(g) }, /* @__PURE__ */ React.createElement("div", { style: S.groupAvatar }, g.name.slice(0, 1).toUpperCase()), /* @__PURE__ */ React.createElement("div", { style: { flex: 1, minWidth: 0, textAlign: "left" } }, /* @__PURE__ */ React.createElement("div", { style: { fontWeight: 600, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" } }, g.name), /* @__PURE__ */ React.createElement("div", { style: { ...S.muted, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" } }, info.preview || "No messages yet")), info.unread > 0 && /* @__PURE__ */ React.createElement("span", { "data-role": "unread-badge", style: S.badge }, info.unread > 99 ? "99+" : info.unread));
  })), /* @__PURE__ */ React.createElement("div", { style: S.bottomBar }, /* @__PURE__ */ React.createElement("button", { style: S.secondary, onClick: () => setJoining(true) }, /* @__PURE__ */ React.createElement(LogIn, { size: 18 }), " Join"), /* @__PURE__ */ React.createElement("button", { style: S.primary, onClick: () => setCreating(true) }, /* @__PURE__ */ React.createElement(Plus, { size: 18 }), " Create")), creating && /* @__PURE__ */ React.createElement(Modal, { onClose: () => setCreating(false), title: "Create community" }, /* @__PURE__ */ React.createElement("label", { style: S.label }, "Community name"), /* @__PURE__ */ React.createElement("input", { style: S.input, value: newName, onChange: (e) => setNewName(e.target.value), onKeyDown: onEnter(createGroup), placeholder: "Oak Street Neighbors", maxLength: 40 }), /* @__PURE__ */ React.createElement("button", { style: { ...S.primary, marginTop: 16, opacity: newName.trim() ? 1 : 0.5 }, disabled: !newName.trim(), onClick: createGroup }, "Create")), settingsOpen && /* @__PURE__ */ React.createElement(SettingsModal, { session, actions: [], onClose: () => setSettingsOpen(false), onLogout }), joining && /* @__PURE__ */ React.createElement(JoinModal, { session, prefill: pendingInvite, onClose: () => {
    setJoining(false);
    clearInvite();
  }, onJoined: (g) => {
    setJoining(false);
    clearInvite();
    refresh();
    onOpen(g);
  } }));
}
function JoinModal({ session, prefill, onClose, onJoined }) {
  const [code, setCode] = useState(prefill || "");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const doJoin = async () => {
    const raw = code.trim();
    if (!raw || busy) return;
    setBusy(true);
    setErr("");
    const r = await api.post("/api/group/join", { key: session.key, sessionId: session.sessionId, code: raw });
    setBusy(false);
    if (r && r.ok) return onJoined(r.group);
    if (r && r.error === "banned") return setErr("You've been removed from this community and can't rejoin.");
    if (r && r.error === "not-found") return setErr("No community found for that code.");
    setErr("Could not join.");
  };
  return /* @__PURE__ */ React.createElement(Modal, { onClose, title: "Join community" }, /* @__PURE__ */ React.createElement("label", { style: S.label }, "Invite code or link"), /* @__PURE__ */ React.createElement("input", { style: S.input, value: code, onChange: (e) => {
    const v = e.target.value;
    const m = v.match(/join=([A-Za-z0-9_-]+)/);
    setCode(m ? m[1] : v);
  }, onKeyDown: onEnter(doJoin), placeholder: "paste invite link or code" }), err && /* @__PURE__ */ React.createElement("div", { style: S.error }, err), /* @__PURE__ */ React.createElement("button", { style: { ...S.primary, marginTop: 16, opacity: code.trim() ? 1 : 0.5 }, disabled: !code.trim() || busy, onClick: doJoin }, busy ? "Joining\u2026" : "Join community"));
}
function GroupApp({ session, group, setGroup, tab, setTab, onLeave, onLogout }) {
  const [showInvite, setShowInvite] = useState(false);
  const [showAdmin, setShowAdmin] = useState(false);
  const [changingName, setChangingName] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [showMembers, setShowMembers] = useState(false);
  const me = group.members[session.key];
  const isOwner = group.ownerKey === session.key;
  const isAdmin = isOwner || (group.admins || []).includes(session.key);
  const memberCount = Object.keys(group.members).length;
  const needsName = !me || !me.username;
  const [mutes, toggleMute] = useMutes(group.id, session.key);
  const lastGroup = useRef("");
  const reloadGroup = useCallback(async () => {
    const g = await sget(groupKey(group.id));
    if (!g) return;
    if (!g.members[session.key] || (g.banned || []).includes(session.key)) {
      onLeave();
      return;
    }
    const sig = JSON.stringify(g);
    if (sig !== lastGroup.current) {
      lastGroup.current = sig;
      setGroup(g);
    }
  }, [group.id, session.key, setGroup, onLeave]);
  useEffect(() => {
    const t = setInterval(reloadGroup, 3e3);
    return () => clearInterval(t);
  }, [reloadGroup]);
  useLiveEvent(reloadGroup);
  if (needsName) return /* @__PURE__ */ React.createElement(UsernamePicker, { session, group, onSet: (g) => setGroup(g), onLeave });
  return /* @__PURE__ */ React.createElement("div", { style: S.screen }, /* @__PURE__ */ React.createElement("div", { "data-role": "group-header", style: S.groupHeader }, /* @__PURE__ */ React.createElement("div", { style: { display: "flex", alignItems: "center", gap: 4, minWidth: 0 } }, /* @__PURE__ */ React.createElement("button", { style: S.iconBtn, title: "Back to your communities", onClick: onLeave }, /* @__PURE__ */ React.createElement(ChevronLeft, { size: 20 })), /* @__PURE__ */ React.createElement("div", { style: { minWidth: 0, lineHeight: 1.25 } }, /* @__PURE__ */ React.createElement("div", { "data-role": "group-name", style: { fontWeight: 700, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" } }, group.name), /* @__PURE__ */ React.createElement("button", { style: { ...S.nameBtn, maxWidth: "100%", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", display: "block" }, title: "Change your username", onClick: () => setChangingName(true) }, me.username, " \u270E", isOwner ? " \xB7 owner" : isAdmin ? " \xB7 admin" : ""))), /* @__PURE__ */ React.createElement("button", { "data-role": "member-count", style: S.memberCountBtn, title: "See members", onClick: () => setShowMembers(true) }, /* @__PURE__ */ React.createElement(Users, { size: 14 }), memberCount, " member", memberCount === 1 ? "" : "s"), /* @__PURE__ */ React.createElement("div", { style: { display: "flex", alignItems: "center", justifyContent: "flex-end", gap: 2 } }, /* @__PURE__ */ React.createElement(
    "button",
    {
      style: { ...S.iconBtn, color: searchOpen && tab === "general" ? ACCENT : TEXT },
      title: "Search messages",
      onClick: () => {
        if (tab !== "general") {
          setTab("general");
          setSearchOpen(true);
        } else setSearchOpen((v) => !v);
      }
    },
    /* @__PURE__ */ React.createElement(Search, { size: 19 })
  ), /* @__PURE__ */ React.createElement("button", { style: S.iconBtn, title: "Settings", onClick: () => setSettingsOpen(true) }, /* @__PURE__ */ React.createElement(Settings, { size: 19 })))), /* @__PURE__ */ React.createElement("div", { style: S.tabs }, /* @__PURE__ */ React.createElement("button", { style: { ...S.tab, ...tab === "general" ? S.tabActive : {} }, onClick: () => setTab("general") }, /* @__PURE__ */ React.createElement(MessageSquare, { size: 16 }), " General"), /* @__PURE__ */ React.createElement("button", { style: { ...S.tab, ...tab === "forum" ? S.tabActive : {} }, onClick: () => setTab("forum") }, /* @__PURE__ */ React.createElement(MapPin, { size: 16 }), " Forum")), tab === "general" ? /* @__PURE__ */ React.createElement(GeneralChat, { session, group, me, isAdmin, mutes, onToggleMute: toggleMute, onGroupChange: reloadGroup, searchOpen, onCloseSearch: () => setSearchOpen(false) }) : /* @__PURE__ */ React.createElement(Forum, { session, group, me, isAdmin, mutes }), settingsOpen && /* @__PURE__ */ React.createElement(SettingsModal, { session, onClose: () => setSettingsOpen(false), onLogout, actions: [
    { icon: /* @__PURE__ */ React.createElement(QrCode, { size: 18 }), label: "Invite people", onClick: () => setShowInvite(true) },
    ...isAdmin ? [{ icon: /* @__PURE__ */ React.createElement(Shield, { size: 18 }), label: "Manage members", onClick: () => setShowAdmin(true) }] : []
  ] }), showMembers && /* @__PURE__ */ React.createElement(MembersModal, { group, meKey: session.key, onClose: () => setShowMembers(false) }), showInvite && /* @__PURE__ */ React.createElement(InviteModal, { group, session, onClose: () => setShowInvite(false), onChange: reloadGroup }), showAdmin && isAdmin && /* @__PURE__ */ React.createElement(AdminModal, { session, group, isOwner, onClose: () => setShowAdmin(false), onChange: reloadGroup, onDeleted: onLeave }), changingName && /* @__PURE__ */ React.createElement(ChangeNameModal, { session, group, me, onClose: () => setChangingName(false), onChanged: (g) => {
    setGroup(g);
  } }));
}
function MembersModal({ group, meKey, onClose }) {
  const admins = group.admins || [];
  const rank = (k) => k === group.ownerKey ? 0 : admins.includes(k) ? 1 : 2;
  const list = Object.entries(group.members).map(([k, info]) => ({ k, name: info && info.username || "(no name yet)", rank: rank(k) })).sort((a, b) => a.rank - b.rank || a.name.localeCompare(b.name, void 0, { sensitivity: "base" }));
  return /* @__PURE__ */ React.createElement(Modal, { onClose, title: `Members \xB7 ${list.length}` }, /* @__PURE__ */ React.createElement("div", { "data-role": "member-list", style: { display: "flex", flexDirection: "column", gap: 8 } }, list.map((m) => /* @__PURE__ */ React.createElement("div", { key: m.k, "data-role": "member-row", style: S.memberRow }, /* @__PURE__ */ React.createElement("div", { style: S.groupAvatar }, m.name.slice(0, 1).toUpperCase()), /* @__PURE__ */ React.createElement("div", { style: { flex: 1, minWidth: 0, fontWeight: 600, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" } }, m.name, m.k === meKey && /* @__PURE__ */ React.createElement("span", { style: { ...S.muted, fontWeight: 400 } }, " (you)")), m.rank === 0 && /* @__PURE__ */ React.createElement("span", { "data-role": "role-badge", style: { ...S.pill, background: "#fbbf2422", color: "#fbbf24", display: "inline-flex", alignItems: "center", gap: 4 } }, /* @__PURE__ */ React.createElement(Crown, { size: 11 }), " OWNER"), m.rank === 1 && /* @__PURE__ */ React.createElement("span", { "data-role": "role-badge", style: { ...S.pill, background: "#2dd4bf22", color: ACCENT, display: "inline-flex", alignItems: "center", gap: 4 } }, /* @__PURE__ */ React.createElement(Shield, { size: 11 }), " ADMIN")))));
}
function SettingsModal({ session, actions, onClose, onLogout }) {
  const [shown, setShown] = useState(false);
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    await copyText(session.key);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };
  return /* @__PURE__ */ React.createElement(Modal, { onClose, title: "Settings" }, actions.length > 0 && /* @__PURE__ */ React.createElement("div", { style: S.settingsGroup }, actions.map((a) => /* @__PURE__ */ React.createElement("button", { key: a.label, style: S.settingsRow, onClick: () => {
    onClose();
    a.onClick();
  } }, a.icon, /* @__PURE__ */ React.createElement("span", null, a.label)))), /* @__PURE__ */ React.createElement("label", { style: S.label }, "Login key"), /* @__PURE__ */ React.createElement("div", { "data-role": "login-key", style: { ...S.keyBox, marginTop: 0, padding: "8px 8px 8px 14px" } }, /* @__PURE__ */ React.createElement("span", { "data-role": "login-key-text", style: { fontFamily: "monospace", fontSize: 15, letterSpacing: 1, flex: 1, wordBreak: "break-all" } }, shown ? session.key.replace(/(.{4})/g, "$1 ").trim() : "\u2022\u2022\u2022\u2022 \u2022\u2022\u2022\u2022 \u2022\u2022\u2022\u2022 \u2022\u2022\u2022\u2022"), /* @__PURE__ */ React.createElement("button", { style: S.iconBtn, title: shown ? "Hide login key" : "Show login key", onClick: () => setShown((v) => !v) }, shown ? /* @__PURE__ */ React.createElement(EyeOff, { size: 16 }) : /* @__PURE__ */ React.createElement(Eye, { size: 16 })), /* @__PURE__ */ React.createElement("button", { style: S.iconBtn, title: "Copy login key", onClick: copy }, copied ? /* @__PURE__ */ React.createElement(Check, { size: 16, color: ACCENT }) : /* @__PURE__ */ React.createElement(Copy, { size: 16 }))), /* @__PURE__ */ React.createElement("p", { style: { ...S.muted, marginTop: 6 } }, "Your key is the only way back into your account. Keep it private."), /* @__PURE__ */ React.createElement("button", { style: { ...S.settingsRow, ...S.settingsLogout }, onClick: () => {
    onClose();
    onLogout();
  } }, /* @__PURE__ */ React.createElement(LogOut, { size: 18 }), /* @__PURE__ */ React.createElement("span", null, "Log out")));
}
function UsernamePicker({ session, group, onSet, onLeave }) {
  const [name, setName] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    if (!name.trim() || busy) return;
    setBusy(true);
    setErr("");
    const r = await api.post("/api/group/claimname", { key: session.key, sessionId: session.sessionId, gid: group.id, username: name.trim() });
    setBusy(false);
    if (r && r.ok) return onSet(r.group);
    if (r && r.error === "taken") return setErr("That username is unavailable in this community.");
    if (r && r.error === "invalid") return setErr("Pick a name up to 24 characters.");
    setErr("Could not set username.");
  };
  return /* @__PURE__ */ React.createElement("div", { style: S.center }, /* @__PURE__ */ React.createElement("div", { style: S.card, className: "reveal" }, /* @__PURE__ */ React.createElement("div", { style: S.brand }, "Pick your name"), /* @__PURE__ */ React.createElement("p", { style: S.sub }, "Choose a username for ", /* @__PURE__ */ React.createElement("b", null, group.name), ". Once taken, it's reserved for you and no one else can use it."), /* @__PURE__ */ React.createElement("label", { style: S.label }, "Username"), /* @__PURE__ */ React.createElement("input", { style: S.input, value: name, onChange: (e) => setName(e.target.value), onKeyDown: onEnter(submit), placeholder: "e.g. jordan_m", maxLength: 24 }), err && /* @__PURE__ */ React.createElement("div", { style: S.error }, err), /* @__PURE__ */ React.createElement("button", { style: { ...S.primary, marginTop: 14, opacity: name.trim() ? 1 : 0.5 }, disabled: !name.trim() || busy, onClick: submit }, busy ? "Checking\u2026" : "Join community"), /* @__PURE__ */ React.createElement("button", { style: S.ghost, onClick: onLeave }, "Back")));
}
function ChangeNameModal({ session, group, me, onClose, onChanged }) {
  const [name, setName] = useState(me.username || "");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    if (!name.trim() || busy) return;
    setBusy(true);
    setErr("");
    const r = await api.post("/api/group/claimname", { key: session.key, sessionId: session.sessionId, gid: group.id, username: name.trim() });
    setBusy(false);
    if (r && r.ok) {
      onChanged(r.group);
      onClose();
      return;
    }
    if (r && r.error === "taken") return setErr("That username is unavailable in this community.");
    if (r && r.error === "cooldown") return setErr(`You can change your name again in ${r.daysLeft} day(s).`);
    if (r && r.error === "invalid") return setErr("Pick a name up to 24 characters.");
    setErr("Could not change name.");
  };
  return /* @__PURE__ */ React.createElement(Modal, { onClose, title: "Change username" }, /* @__PURE__ */ React.createElement("p", { style: S.muted }, "You can change your name once every 60 days. Everyone will see a note that your name changed. Your old name stays reserved to you."), /* @__PURE__ */ React.createElement("label", { style: { ...S.label, marginTop: 12 } }, "New username"), /* @__PURE__ */ React.createElement("input", { style: S.input, value: name, onChange: (e) => setName(e.target.value), onKeyDown: onEnter(submit), maxLength: 24 }), err && /* @__PURE__ */ React.createElement("div", { style: S.error }, err), /* @__PURE__ */ React.createElement("button", { style: { ...S.primary, marginTop: 14, opacity: name.trim() ? 1 : 0.5 }, disabled: !name.trim() || busy, onClick: submit }, busy ? "Saving\u2026" : "Save"));
}
function useItems(prefix, ms = 2500) {
  const [items, setItems] = useState(() => roomCache.get(prefix) || []);
  const [ready, setReady] = useState(() => roomCache.has(prefix));
  const sigRef = useRef(sigOf(roomCache.get(prefix)));
  const apply = useCallback((list) => {
    const sig = sigOf(list);
    if (sig !== sigRef.current) {
      sigRef.current = sig;
      setItems(list);
    }
  }, []);
  const reload = useCallback(async () => {
    apply(await syncRoom(prefix, true));
  }, [prefix, apply]);
  const poll = useCallback(async () => {
    apply(await syncRoom(prefix));
    setReady(true);
  }, [prefix, apply]);
  useEffect(() => {
    poll();
    const t = setInterval(poll, ms);
    const onVisible = () => {
      if (!document.hidden) poll();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [poll, ms]);
  useLiveEvent(poll);
  const mutate = useCallback((fn) => {
    const next = fn(roomCache.get(prefix) || []);
    if (!next) return;
    roomCache.set(prefix, next);
    sigRef.current = sigOf(next);
    setItems(next);
  }, [prefix]);
  return [items, reload, mutate, ready];
}
const excerptOf = (t) => String(t || "").replace(/\s+/g, " ").trim().slice(0, 90);
const msgExcerpt = (m) => m && m.poll ? "\u{1F4CA} " + excerptOf(m.text) : m && m.text ? excerptOf(m.text) : m && m.image ? "\u{1F4F7} Photo" : "";
const IMAGE_MAX_SIDE = 1600, IMAGE_MAX_BYTES = 8e6;
const imageUrl = (img) => `/api/image/${img.id}.${img.ext}`;
async function decodeImage(file) {
  if (window.createImageBitmap) {
    try {
      return await createImageBitmap(file, { imageOrientation: "from-image" });
    } catch {
    }
  }
  const url = URL.createObjectURL(file);
  try {
    return await new Promise((res, rej) => {
      const i = new window.Image();
      i.onload = () => res(i);
      i.onerror = rej;
      i.src = url;
    });
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }
}
const isHeic = (file) => /heic|heif/i.test(file.type || "") || /\.hei[cf]$/i.test(file.name || "");
async function prepareImage(file) {
  let src;
  try {
    src = await decodeImage(file);
  } catch {
    throw new Error(isHeic(file) ? "heic" : "unreadable");
  }
  const sw = src.naturalWidth || src.width, sh = src.naturalHeight || src.height;
  if (/gif/i.test(file.type || "")) {
    if (src.close) src.close();
    if (file.size > IMAGE_MAX_BYTES) throw new Error("image-too-large");
    return { blob: file, w: sw, h: sh };
  }
  const scale = Math.min(1, IMAGE_MAX_SIDE / Math.max(sw, sh));
  const w = Math.max(1, Math.round(sw * scale)), h = Math.max(1, Math.round(sh * scale));
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const ctx = c.getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(src, 0, 0, w, h);
  if (src.close) src.close();
  const blob = await new Promise((res, rej) => c.toBlob((b) => b ? res(b) : rej(new Error("unreadable")), "image/jpeg", 0.8));
  return { blob, w, h };
}
const IMAGE_ERRORS = {
  heic: "This browser can't open HEIC photos. Share the photo as a JPEG instead.",
  "image-too-large": "That picture is too large (8 MB at most).",
  "bad-image": "That file isn't a picture that can be sent.",
  unreadable: "That picture couldn't be opened."
};
const imageError = (code) => IMAGE_ERRORS[code] || "Could not send the picture. Tap send to try again.";
const imageFrom = (dt) => {
  if (!dt) return null;
  for (const f of dt.files || []) if (/^image\//.test(f.type)) return f;
  for (const it of dt.items || []) if (it.kind === "file" && /^image\//.test(it.type)) {
    const f = it.getAsFile();
    if (f) return f;
  }
  return null;
};
function MsgImage({ img, onOpen, maxW = 260 }) {
  const w = Math.min(maxW, img.w || maxW);
  const h = Math.min(320, Math.round(w * (img.h || 1) / (img.w || 1)));
  return /* @__PURE__ */ React.createElement("button", { "data-role": "msg-image", title: "Open picture", style: S.msgImageBtn, onClick: (e) => {
    e.stopPropagation();
    onOpen();
  } }, /* @__PURE__ */ React.createElement("img", { src: imageUrl(img), alt: "Picture", loading: "lazy", style: { ...S.msgImage, width: w, height: h } }));
}
function Lightbox({ m, onClose }) {
  useEffect(() => {
    const onKey = (e) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);
  return /* @__PURE__ */ React.createElement("div", { "data-role": "lightbox", style: S.lightbox, onClick: onClose }, /* @__PURE__ */ React.createElement("button", { style: S.lightboxClose, title: "Close picture", onClick: onClose }, /* @__PURE__ */ React.createElement(X, { size: 22 })), /* @__PURE__ */ React.createElement("img", { src: imageUrl(m.image), alt: "Picture", style: S.lightboxImg }), m.text && /* @__PURE__ */ React.createElement("div", { style: S.lightboxCaption }, m.text));
}
const seenKey = (gid, meKey) => `cc_seen:${gid}:${meKey}`;
const getSeen = (gid, meKey) => {
  try {
    return Number(localStorage.getItem(seenKey(gid, meKey))) || 0;
  } catch {
    return 0;
  }
};
const markSeen = (gid, meKey, ts) => {
  try {
    localStorage.setItem(seenKey(gid, meKey), String(ts));
  } catch {
  }
};
function useMutes(gid, meKey) {
  const key = `cc_mutes:${gid}:${meKey}`;
  const [mutes, setMutes] = useState(() => {
    try {
      const v = JSON.parse(localStorage.getItem(key));
      return Array.isArray(v) ? v : [];
    } catch {
      return [];
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem(key, JSON.stringify(mutes));
    } catch {
    }
  }, [key, mutes]);
  const toggle = useCallback((authorKey) => setMutes((prev) => prev.includes(authorKey) ? prev.filter((k) => k !== authorKey) : [...prev, authorKey]), []);
  return [mutes, toggle];
}
const EMOJI = ["\u{1F600}", "\u{1F604}", "\u{1F602}", "\u{1F979}", "\u{1F60A}", "\u{1F60D}", "\u{1F60E}", "\u{1F914}", "\u{1F605}", "\u{1F609}", "\u{1F643}", "\u{1F634}", "\u{1F622}", "\u{1F62D}", "\u{1F621}", "\u{1F92F}", "\u{1F44D}", "\u{1F44E}", "\u{1F44F}", "\u{1F64C}", "\u{1F64F}", "\u{1F4AA}", "\u{1F91D}", "\u{1F44B}", "\u270C\uFE0F", "\u{1F91E}", "\u2764\uFE0F", "\u{1F9E1}", "\u{1F49A}", "\u{1F499}", "\u{1F525}", "\u2728", "\u{1F389}", "\u{1F382}", "\u2615", "\u{1F355}", "\u26BD", "\u{1F3AE}", "\u{1F3B5}", "\u{1F4F7}", "\u2705", "\u274C", "\u26A0\uFE0F", "\u{1F3AF}", "\u{1F4A1}", "\u{1F680}", "\u{1F327}\uFE0F", "\u{1F31E}"];
const REACTIONS = ["\u{1F44D}", "\u{1F44E}", "\u2764\uFE0F", "\u{1F525}", "\u{1F4AF}", "\u{1F602}", "\u{1F62C}", "\u{1F921}", "\u{1F928}", "\u{1F914}", "\u{1F440}", "\u{1FAE1}", "\u{1FAE0}", "\u{1F60D}", "\u{1F92F}", "\u{1F621}", "\u{1F974}", "\u{1F91D}", "\u{1F4AA}"];
const QUICK_REACTIONS = REACTIONS.slice(0, 5);
const MORE_REACTIONS = REACTIONS.slice(5);
const COMPOSER_LINE = 20, COMPOSER_PAD = 9, COMPOSER_ROWS = 6;
const readBox = (el) => {
  if (!el) return "";
  const t = typeof el.innerText === "string" ? el.innerText : el.textContent;
  return (t || "").replace(/\u00a0/g, " ").replace(/\n$/, "");
};
function Composer({ me, onSend, placeholder, editing, uploadImage, onPoll }) {
  const [text, setText] = useState("");
  const [anonOverride, setAnonOverride] = useState(null);
  const [emojiOpen, setEmojiOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [attach, setAttach] = useState(null);
  const [attachErr, setAttachErr] = useState("");
  const [sending, setSending] = useState(false);
  const inputRef = useRef(null);
  const fileRef = useRef(null);
  const attachRef = useRef(null);
  const wasEditing = useRef(false);
  const anon = !!anonOverride;
  const allowImage = !!uploadImage;
  const setBox = (t) => {
    const el = inputRef.current;
    if (!el) return;
    el.textContent = t;
    setText(t);
    if (document.activeElement === el && t) {
      const r = document.createRange();
      r.selectNodeContents(el);
      r.collapse(false);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(r);
    }
  };
  const insertText = (t) => {
    const el = inputRef.current;
    if (!el) return;
    el.focus();
    let done = false;
    try {
      done = document.execCommand("insertText", false, t);
    } catch {
    }
    if (!done) el.textContent = readBox(el) + t;
    sync();
  };
  const sync = () => {
    const el = inputRef.current;
    if (!el) return;
    for (const img of el.querySelectorAll("img")) {
      const src = img.getAttribute("src");
      img.remove();
      if (src && allowImage) fetch(src).then((r) => r.blob()).then((b) => startAttach(new File([b], "keyboard." + (b.type.split("/")[1] || "gif"), { type: b.type || "image/gif" }))).catch(() => {
      });
    }
    const t = readBox(el);
    if (!t.trim() && el.innerHTML && !el.textContent) el.innerHTML = "";
    setText(t);
  };
  const dropAttach = () => {
    const a = attachRef.current;
    if (a && a.previewUrl) URL.revokeObjectURL(a.previewUrl);
    attachRef.current = null;
    setAttach(null);
    setAttachErr("");
  };
  const upload = (job) => {
    job.done = null;
    job.promise = uploadImage(job.file).then((r) => {
      job.done = r || { ok: false };
      if (attachRef.current === job && !job.done.ok) setAttachErr(imageError(job.done.error));
      return job.done;
    });
  };
  const startAttach = (file) => {
    if (!allowImage || !file) return;
    dropAttach();
    let previewUrl = "";
    try {
      previewUrl = URL.createObjectURL(file);
    } catch {
    }
    const job = { file, previewUrl };
    attachRef.current = job;
    upload(job);
    setAttach(job);
    setAttachErr("");
    if (inputRef.current) inputRef.current.focus();
  };
  const send = async () => {
    const caption = readBox(inputRef.current).trim();
    if (attach && !editing) {
      if (sending) return;
      const job = attach;
      setSending(true);
      setEmojiOpen(false);
      setMenuOpen(false);
      setAttachErr("");
      if (job.done && !job.done.ok) upload(job);
      let r = await job.promise;
      let res = r && r.ok ? await onSend(caption, anon, r.imageId) : r && r.error || false;
      if (res === "image-expired") {
        upload(job);
        r = await job.promise;
        res = r && r.ok ? await onSend(caption, anon, r.imageId) : r && r.error || false;
      }
      setSending(false);
      if (attachRef.current !== job) return;
      if (res !== true) {
        setAttachErr(imageError(res));
        return;
      }
      dropAttach();
      setBox("");
      return;
    }
    if (!caption && !(editing && editing.image)) return;
    onSend(caption, anon);
    setBox("");
    setEmojiOpen(false);
    setMenuOpen(false);
  };
  const pickImage = (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = "";
    startAttach(file);
  };
  const onPaste = (e) => {
    const dt = e.clipboardData;
    if (!dt) return;
    e.preventDefault();
    const file = imageFrom(dt);
    if (file) {
      if (!editing) startAttach(file);
      return;
    }
    const t = dt.getData("text/plain");
    if (t) insertText(t);
  };
  const onDrop = (e) => {
    const dt = e.dataTransfer;
    if (!dt) return;
    e.preventDefault();
    const file = imageFrom(dt);
    if (file) {
      if (!editing) startAttach(file);
      return;
    }
    const t = dt.getData("text/plain");
    if (t) insertText(t);
  };
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    const onBefore = (e) => {
      const file = imageFrom(e.dataTransfer);
      if (file) {
        e.preventDefault();
        if (!editing) startAttach(file);
      }
    };
    el.addEventListener("beforeinput", onBefore);
    return () => el.removeEventListener("beforeinput", onBefore);
  });
  useEffect(() => () => {
    const a = attachRef.current;
    if (a && a.previewUrl) URL.revokeObjectURL(a.previewUrl);
  }, []);
  const editKey = editing ? editing._key : null;
  useEffect(() => {
    if (editKey) {
      setEmojiOpen(false);
      if (inputRef.current) inputRef.current.focus();
      setBox(editing.text || "");
    } else if (wasEditing.current) setBox("");
    wasEditing.current = !!editKey;
  }, [editKey]);
  useEffect(() => {
    if (!emojiOpen) return;
    const close = () => setEmojiOpen(false);
    document.addEventListener("click", close);
    return () => document.removeEventListener("click", close);
  }, [emojiOpen]);
  useEffect(() => {
    if (!menuOpen) return;
    const close = () => setMenuOpen(false);
    document.addEventListener("click", close);
    return () => document.removeEventListener("click", close);
  }, [menuOpen]);
  return /* @__PURE__ */ React.createElement(React.Fragment, null, attach && !editing && /* @__PURE__ */ React.createElement("div", { "data-role": "attach-bar", style: S.attachBar }, /* @__PURE__ */ React.createElement("img", { src: attach.previewUrl, alt: "Picture to send", style: S.attachThumb }), /* @__PURE__ */ React.createElement("div", { style: { flex: 1, minWidth: 0, fontSize: 13, color: attachErr ? "#f87171" : MUTED } }, attachErr || (sending ? "Sending\u2026" : "")), !sending && /* @__PURE__ */ React.createElement("button", { style: S.iconBtn, title: "Remove picture", onClick: dropAttach }, /* @__PURE__ */ React.createElement(X, { size: 16 }))), /* @__PURE__ */ React.createElement("div", { style: S.composer }, emojiOpen && /* @__PURE__ */ React.createElement("div", { "data-role": "emoji-panel", style: S.emojiPanel, onClick: (e) => e.stopPropagation() }, EMOJI.map((e) => /* @__PURE__ */ React.createElement("button", { key: e, style: S.emojiBtn, onMouseDown: (ev) => ev.preventDefault(), onClick: () => insertText(e) }, e))), allowImage && /* @__PURE__ */ React.createElement("input", { ref: fileRef, type: "file", accept: "image/*", "data-role": "image-input", style: { display: "none" }, onChange: pickImage }), menuOpen && /* @__PURE__ */ React.createElement("div", { "data-role": "composer-menu", style: S.composerMenu, onClick: (e) => e.stopPropagation() }, /* @__PURE__ */ React.createElement(
    "button",
    {
      "data-role": "composer-menu-item",
      style: { ...S.menuItem, ...editing ? { opacity: 0.4, cursor: "default" } : {} },
      disabled: !!editing,
      onMouseDown: (ev) => ev.preventDefault(),
      title: editing ? "An edit keeps the message's name" : anon ? "Sending anonymously" : "Sending as " + me.username,
      onClick: () => setAnonOverride(!anon)
    },
    anon ? /* @__PURE__ */ React.createElement(EyeOff, { size: 18, color: ACCENT }) : /* @__PURE__ */ React.createElement(Eye, { size: 18 }),
    /* @__PURE__ */ React.createElement("span", { style: { flex: 1 } }, "Anonymous"),
    /* @__PURE__ */ React.createElement("span", { style: { ...S.pill, background: anon ? "#2dd4bf22" : "#ffffff14", color: anon ? ACCENT : "#9fb0bd" } }, anon ? "ON" : "OFF")
  ), /* @__PURE__ */ React.createElement("button", { "data-role": "composer-menu-item", style: S.menuItem, title: "Emoji", onMouseDown: (ev) => ev.preventDefault(), onClick: () => {
    setMenuOpen(false);
    setEmojiOpen(true);
  } }, /* @__PURE__ */ React.createElement(Smile, { size: 18 }), /* @__PURE__ */ React.createElement("span", null, "Emoji")), allowImage && !editing && /* @__PURE__ */ React.createElement("button", { "data-role": "composer-menu-item", style: S.menuItem, title: "Send a picture", onMouseDown: (ev) => ev.preventDefault(), onClick: () => {
    setMenuOpen(false);
    fileRef.current && fileRef.current.click();
  } }, /* @__PURE__ */ React.createElement(ImagePlus, { size: 18 }), /* @__PURE__ */ React.createElement("span", null, "Picture")), onPoll && !editing && /* @__PURE__ */ React.createElement("button", { "data-role": "composer-menu-item", style: S.menuItem, title: "Create a poll", onMouseDown: (ev) => ev.preventDefault(), onClick: () => {
    setMenuOpen(false);
    onPoll();
  } }, /* @__PURE__ */ React.createElement(BarChart3, { size: 18 }), /* @__PURE__ */ React.createElement("span", null, "Poll"))), /* @__PURE__ */ React.createElement(
    "button",
    {
      "data-role": "composer-plus",
      "data-open": menuOpen ? "1" : "0",
      style: { ...S.composerPlus, ...anon && !editing ? { borderColor: ACCENT, color: ACCENT } : {} },
      title: menuOpen ? "Close options" : "More options",
      onMouseDown: (ev) => ev.preventDefault(),
      onClick: (e) => {
        e.stopPropagation();
        setEmojiOpen(false);
        setMenuOpen((v) => !v);
      }
    },
    /* @__PURE__ */ React.createElement(Plus, { size: 20, style: { transform: menuOpen ? "rotate(45deg)" : "none", transition: "transform .15s ease" } }),
    anon && !editing && /* @__PURE__ */ React.createElement("span", { "data-role": "anon-badge", style: S.anonBadge }, /* @__PURE__ */ React.createElement(EyeOff, { size: 9 }))
  ), /* @__PURE__ */ React.createElement(
    "div",
    {
      ref: inputRef,
      contentEditable: true,
      suppressContentEditableWarning: true,
      role: "textbox",
      "aria-multiline": "true",
      "aria-label": placeholder,
      "data-role": "composer-input",
      "data-placeholder": placeholder,
      "data-empty": text ? "0" : "1",
      style: S.composerInput,
      onInput: sync,
      onPaste,
      onDrop,
      onKeyDown: (e) => {
        if (e.key !== "Enter" || e.nativeEvent && e.nativeEvent.isComposing) return;
        e.preventDefault();
        if (!e.shiftKey) return send();
        let done = false;
        try {
          done = document.execCommand("insertLineBreak");
        } catch {
        }
        if (!done) insertText("\n");
        sync();
      }
    }
  ), /* @__PURE__ */ React.createElement("button", { style: S.sendBtn, title: editing ? "Save edit" : "Send", onMouseDown: (ev) => ev.preventDefault(), onClick: send }, editing ? /* @__PURE__ */ React.createElement(Check, { size: 18 }) : /* @__PURE__ */ React.createElement(Send, { size: 17 }))));
}
const senderLabel = (m) => m.system ? null : m.anon ? anonName(m.author, m.gid, m.ts) : m.authorName;
const previewOf = (m, meKey) => m.system ? m.text : `${m.author === meKey ? "You" : senderLabel(m) || "member"}: ${msgExcerpt(m)}`;
const WINDOW = 150;
function GeneralChat({ session, group, me, isAdmin, mutes, onToggleMute, onGroupChange, searchOpen, onCloseSearch }) {
  const prefix = msgPrefix(group.id);
  const [items, reload, mutate, ready] = useItems(prefix);
  const [shown, setShown] = useState(WINDOW);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState(null);
  const [replyTo, setReplyTo] = useState(null);
  const [editing, setEditing] = useState(null);
  const [lightbox, setLightbox] = useState(null);
  const [pollOpen, setPollOpen] = useState(false);
  const [menuFor, setMenuFor] = useState(null);
  const [threadRoot, setThreadRoot] = useState(null);
  const [revealed, setRevealed] = useState(() => /* @__PURE__ */ new Set());
  const [pinIdx, setPinIdx] = useState(0);
  const [highlight, setHighlight] = useState(null);
  const [jumpTo, setJumpTo] = useState(null);
  const [anchor, setAnchor] = useState(null);
  const [atBottom, setAtBottom] = useState(true);
  const [menuUp, setMenuUp] = useState(false);
  const endRef = useRef(null);
  const feedRef = useRef(null);
  const openedRef = useRef(false);
  const atBottomRef = useRef(true);
  const [openSeen] = useState(() => getSeen(group.id, session.key) || me && me.joinedAt || 0);
  const jumpToBottom = () => {
    setAnchor(null);
    atBottomRef.current = true;
    setAtBottom(true);
    endRef.current && endRef.current.scrollIntoView({ behavior: "smooth" });
  };
  useLayoutEffect(() => {
    if (!items.length) return;
    if (!openedRef.current) {
      openedRef.current = true;
      const firstUnseen = items.find((m) => !m.system && m.author !== session.key && m.ts > openSeen);
      if (firstUnseen) {
        const el = document.getElementById("msg-" + firstUnseen.id);
        if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
        flash(firstUnseen.id);
        setAnchor(firstUnseen.id);
        atBottomRef.current = false;
        setAtBottom(false);
        return;
      }
      const feed = feedRef.current;
      if (feed) feed.scrollTop = feed.scrollHeight;
      return;
    }
    if (atBottomRef.current) endRef.current && endRef.current.scrollIntoView({ behavior: "smooth" });
  }, [items.length]);
  useEffect(() => {
    if (!items.length || !atBottomRef.current) return;
    const newest = items[items.length - 1];
    if (newest && newest.ts > (getSeen(group.id, session.key) || 0)) markSeen(group.id, session.key, newest.ts);
    setAnchor(null);
  }, [items.length, atBottom]);
  const onFeedScroll = () => {
    const el = feedRef.current;
    if (!el) return;
    const bottom = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
    atBottomRef.current = bottom;
    setAtBottom(bottom);
    if (bottom) setAnchor(null);
  };
  const showDown = !atBottom;
  useEffect(() => {
    const close = () => setMenuFor(null);
    document.addEventListener("click", close);
    return () => document.removeEventListener("click", close);
  }, []);
  const muteStamp = (mutes || []).join("|");
  useEffect(() => {
    setRevealed(/* @__PURE__ */ new Set());
  }, [muteStamp]);
  const pins = group.pins || [];
  useEffect(() => {
    setPinIdx(0);
  }, [pins.length]);
  useEffect(() => {
    if (!searchOpen) setQuery("");
  }, [searchOpen]);
  const trimmed = query.trim();
  useEffect(() => {
    if (!trimmed) {
      setResults(null);
      return;
    }
    let dead = false;
    const t = setTimeout(async () => {
      const r = await messageSearch(session, group.id, trimmed);
      if (!dead) setResults(r && r.ok ? r.results : []);
    }, 150);
    return () => {
      dead = true;
      clearTimeout(t);
    };
  }, [trimmed, session.key, session.sessionId, group.id]);
  const flash = (id) => {
    setHighlight(id);
    setTimeout(() => setHighlight(null), 1800);
  };
  const scrollToId = (id) => {
    const el = document.getElementById("msg-" + id);
    if (el) {
      el.scrollIntoView({ behavior: "smooth", block: "center" });
      flash(id);
    }
  };
  useEffect(() => {
    if (!jumpTo) return;
    scrollToId(jumpTo);
    setJumpTo(null);
  }, [jumpTo, items.length]);
  const cyclePin = () => {
    if (!pins.length) return;
    const next = pins.length > 1 ? (pinIdx + 1) % pins.length : pinIdx;
    setPinIdx(next);
    scrollToId(pins[next].id);
  };
  const mutedSet = new Set(mutes || []);
  const byKey = new Map(items.map((m) => [m._key, m]));
  const references = new Set(items.filter((m) => m.replyTo && m.replyTo.key).map((m) => m.replyTo.key));
  const reveal = (k) => setRevealed((prev) => {
    const n = new Set(prev);
    n.add(k);
    return n;
  });
  const rootOf = (m) => {
    let cur = m;
    const seen = /* @__PURE__ */ new Set();
    while (cur && cur.replyTo && cur.replyTo.key) {
      const up = byKey.get(cur.replyTo.key);
      if (!up || seen.has(cur._key)) break;
      seen.add(cur._key);
      cur = up;
    }
    return cur;
  };
  const descendants = (key) => {
    const out = [];
    const seen = /* @__PURE__ */ new Set([key]);
    let frontier = [key];
    while (frontier.length) {
      const next = [];
      for (const fk of frontier) for (const m of items) {
        if (m.replyTo && m.replyTo.key === fk && !seen.has(m._key)) {
          seen.add(m._key);
          out.push(m);
          next.push(m._key);
        }
      }
      frontier = next;
    }
    return out;
  };
  const addLocal = useCallback((m) => mutate((cur) => cur.some((x) => x._key === m._key) ? null : [...cur, m].sort((a, b) => a.ts - b.ts)), [mutate]);
  const dropLocal = useCallback((key) => mutate((cur) => {
    const next = cur.filter((m) => m._key !== key);
    return next.length === cur.length ? null : next;
  }), [mutate]);
  const replaceLocal = useCallback((key, item) => mutate((cur) => {
    const i = cur.findIndex((m) => m._key === key);
    if (i < 0) return null;
    const next = cur.slice();
    next[i] = item;
    return next;
  }), [mutate]);
  const react = async (m, emoji) => {
    const r = await messageReact(session, group.id, m._key, emoji);
    if (r && r.ok && r.message) replaceLocal(m._key, { ...r.message, _key: m._key });
  };
  const postMessage = async (text, anon, parent, imageId) => {
    const r = await messageSend(session, group.id, text, anon, parent ? { key: parent._key } : null, imageId);
    if (r && r.ok && r.message) addLocal({ ...r.message, _key: r.key });
    reload();
    return r && r.ok ? true : r && r.error || false;
  };
  const vote = async (m, optionId) => {
    const r = await pollVote(session, group.id, m._key, optionId);
    if (r && r.ok && r.message) replaceLocal(m._key, { ...r.message, _key: m._key });
  };
  const createPoll = async (question, options, multi) => {
    const parent = replyTo;
    const r = await pollCreate(session, group.id, question, options, multi, parent ? { key: parent._key } : null);
    if (r && r.ok && r.message) {
      addLocal({ ...r.message, _key: r.key });
      setReplyTo(null);
      reload();
      return true;
    }
    return r && r.error || false;
  };
  const uploadImage = useCallback(async (file) => {
    let prep;
    try {
      prep = await prepareImage(file);
    } catch (e) {
      return { ok: false, error: e.message };
    }
    return await imageUpload(session, group.id, prep) || { ok: false, error: "network" };
  }, [session.key, session.sessionId, group.id]);
  const saveEdit = async (m, text) => {
    setEditing(null);
    if (text === m.text) return;
    const r = await messageEdit(session, group.id, m._key, text);
    if (r && r.ok && r.message) replaceLocal(m._key, { ...r.message, _key: m._key });
  };
  const send = (text, anon, image) => {
    if (editing) return saveEdit(editing, text);
    const parent = replyTo;
    if (!image) {
      setReplyTo(null);
      return postMessage(text, anon, parent);
    }
    return postMessage(text, anon, parent, image).then((res) => {
      if (res === true) setReplyTo(null);
      return res;
    });
  };
  const startReply = (m) => {
    setEditing(null);
    setReplyTo(m);
  };
  const startEdit = (m) => {
    setReplyTo(null);
    setEditing(m);
  };
  const del = async (m) => {
    const r = await messageDelete(session, group.id, m._key);
    if (r && r.ok) dropLocal(m._key);
    reload();
  };
  const togglePin = async (m) => {
    await setPin(session, group.id, m._key, !pins.some((p) => p.key === m._key));
    if (onGroupChange) onGroupChange();
  };
  const openThread = (m) => setThreadRoot(rootOf(m));
  const toggleMenu = (m, e) => {
    e.stopPropagation();
    if (menuFor === m.id) {
      setMenuFor(null);
      return;
    }
    const bubble = e.currentTarget.parentElement && e.currentTarget.parentElement.parentElement;
    const feed = feedRef.current;
    let up = false;
    if (bubble && feed) {
      const br = bubble.getBoundingClientRect(), fr = feed.getBoundingClientRect();
      const below = fr.bottom - br.bottom, above = br.top - fr.top;
      up = below < 370 && above > below;
    }
    setMenuUp(up);
    setMenuFor(m.id);
  };
  const pinText = (pin) => {
    const m = byKey.get(pin.key);
    return m ? `${senderLabel(m)}: ${msgExcerpt(m)}` : "Deleted message";
  };
  const unseenIdx = items.findIndex((m) => !m.system && m.author !== session.key && m.ts > openSeen);
  const shownCount = Math.max(shown, unseenIdx >= 0 ? items.length - unseenIdx + 20 : 0);
  const visible = items.length > shownCount ? items.slice(items.length - shownCount) : items;
  return /* @__PURE__ */ React.createElement("div", { style: S.chatArea }, searchOpen && /* @__PURE__ */ React.createElement("div", { "data-role": "search-bar", style: S.searchBar }, /* @__PURE__ */ React.createElement(Search, { size: 16, style: { color: "#7b8a96", flexShrink: 0 } }), /* @__PURE__ */ React.createElement("input", { autoFocus: true, style: S.searchInput, value: query, placeholder: "Search all messages", onChange: (e) => setQuery(e.target.value) }), /* @__PURE__ */ React.createElement("button", { style: S.iconBtn, title: "Close search", onClick: onCloseSearch }, /* @__PURE__ */ React.createElement(X, { size: 16 }))), !trimmed && pins.length > 0 && /* @__PURE__ */ React.createElement("button", { "data-role": "pin-bar", style: S.pinBar, onClick: cyclePin, title: pins.length > 1 ? "Pinned messages \u2014 tap for the next" : "Pinned message" }, /* @__PURE__ */ React.createElement(Pin, { size: 15, style: { color: ACCENT, flexShrink: 0 } }), /* @__PURE__ */ React.createElement("div", { style: { flex: 1, minWidth: 0, textAlign: "left" } }, /* @__PURE__ */ React.createElement("div", { style: S.pinBarLabel }, "Pinned message", pins.length > 1 ? ` ${pinIdx + 1}/${pins.length}` : ""), /* @__PURE__ */ React.createElement("div", { style: S.pinBarText }, pinText(pins[pinIdx] || pins[0])))), /* @__PURE__ */ React.createElement("div", { style: S.feedWrap }, trimmed ? /* @__PURE__ */ React.createElement("div", { style: S.messages }, /* @__PURE__ */ React.createElement("div", { style: { ...S.muted, padding: "2px 4px" } }, results === null ? "Searching\u2026" : `${results.length} result${results.length === 1 ? "" : "s"} across the whole history`), results && results.map((r) => /* @__PURE__ */ React.createElement("button", { key: r.key, style: S.result, onClick: () => {
    setResults(null);
    setQuery("");
    setJumpTo(r.id);
  } }, /* @__PURE__ */ React.createElement("span", { style: { color: SENDER, fontWeight: 600, fontSize: 13 } }, r.anon ? anonName(r.author, group.id, r.ts) : r.authorName || "member"), /* @__PURE__ */ React.createElement("div", { style: S.resultText }, r.text), /* @__PURE__ */ React.createElement("div", { "data-role": "msg-stamp", style: S.stamp }, fmtStamp(r.ts)))), results && results.length === 0 && /* @__PURE__ */ React.createElement("div", { style: S.empty }, /* @__PURE__ */ React.createElement("p", { style: S.muted }, "No messages match \u201C", trimmed, "\u201D."))) : /* @__PURE__ */ React.createElement("div", { ref: feedRef, onScroll: onFeedScroll, "data-role": "feed", "data-unread-anchor": anchor || void 0, style: S.messages }, items.length === 0 && /* @__PURE__ */ React.createElement("div", { style: S.empty }, /* @__PURE__ */ React.createElement("p", { style: S.muted }, ready ? "Be the first to say hello \u{1F44B}" : "Loading messages\u2026")), visible.length < items.length && /* @__PURE__ */ React.createElement("button", { "data-role": "show-earlier", style: S.showEarlier, onClick: () => setShown(shownCount + WINDOW) }, "Show earlier messages"), visible.map((m) => {
    if (m.system) return /* @__PURE__ */ React.createElement("div", { key: m.id, id: "msg-" + m.id, style: S.systemMsg, className: "reveal" }, m.text);
    const mine = m.author === session.key;
    const isMuted = mutedSet.has(m.author);
    const inChain = references.has(m._key) || !!m.replyTo;
    const pinned = pins.some((p) => p.key === m._key);
    if (isMuted && !inChain) return null;
    if (isMuted && !revealed.has(m._key)) {
      return /* @__PURE__ */ React.createElement("div", { key: m.id, id: "msg-" + m.id, style: { ...S.bubbleRow, justifyContent: mine ? "flex-end" : "flex-start" }, className: "reveal" }, /* @__PURE__ */ React.createElement("div", { style: { ...S.bubble, ...mine ? S.bubbleMine : {}, ...S.mutedBubble, ...highlight === m.id ? S.bubbleFlash : {} } }, /* @__PURE__ */ React.createElement("div", { style: S.bubbleHead }, /* @__PURE__ */ React.createElement("span", { style: { color: MUTED, fontWeight: 600, display: "inline-flex", alignItems: "center", gap: 4 } }, /* @__PURE__ */ React.createElement(BellOff, { size: 11 }), " Muted message"), /* @__PURE__ */ React.createElement("button", { style: S.showBtn, title: "Show this message", onClick: () => reveal(m._key) }, "Show")), /* @__PURE__ */ React.createElement("div", { style: { fontSize: 13, color: MUTED, fontStyle: "italic" } }, "Hidden because you muted this user."), /* @__PURE__ */ React.createElement("div", { "data-role": "msg-stamp", style: S.stamp }, fmtStamp(m.ts))));
    }
    const root = rootOf(m);
    const hasThread = !!root && descendants(root._key).length > 0;
    return /* @__PURE__ */ React.createElement("div", { key: m.id, id: "msg-" + m.id, style: { ...S.bubbleRow, justifyContent: mine ? "flex-end" : "flex-start", ...menuFor === m.id ? S.bubbleRowActive : {} }, className: "reveal" }, /* @__PURE__ */ React.createElement("div", { style: { ...S.bubble, ...mine ? S.bubbleMine : {}, ...highlight === m.id ? S.bubbleFlash : {} } }, /* @__PURE__ */ React.createElement("div", { style: S.bubbleHead }, /* @__PURE__ */ React.createElement("span", { style: { color: SENDER, fontWeight: 600 } }, m.anon && /* @__PURE__ */ React.createElement(EyeOff, { size: 11, style: { verticalAlign: -1, marginRight: 3 } }), senderLabel(m)), pinned && /* @__PURE__ */ React.createElement(Pin, { size: 11, style: { color: ACCENT, flexShrink: 0 } }), /* @__PURE__ */ React.createElement("button", { style: S.miniDel, title: "Message options", onClick: (e) => toggleMenu(m, e) }, /* @__PURE__ */ React.createElement(MoreVertical, { size: 14 }))), menuFor === m.id && /* @__PURE__ */ React.createElement(
      MsgMenu,
      {
        mine,
        isAdmin,
        hasThread,
        muted: isMuted,
        pinned,
        menuUp,
        canEdit: !m.poll,
        onClose: () => setMenuFor(null),
        onReply: () => startReply(m),
        onEdit: () => startEdit(m),
        onThread: () => openThread(m),
        onToggleMute: () => onToggleMute(m.author),
        onTogglePin: () => togglePin(m),
        onDelete: () => del(m),
        onReact: (emoji) => react(m, emoji)
      }
    ), m.replyTo && /* @__PURE__ */ React.createElement(ReplyPreview, { replyTo: m.replyTo, byKey, mutedSet, revealed, onReveal: reveal }), m.image && /* @__PURE__ */ React.createElement(MsgImage, { img: m.image, onOpen: () => setLightbox(m) }), m.poll ? /* @__PURE__ */ React.createElement(PollCard, { m, meKey: session.key, onVote: (oid) => vote(m, oid) }) : m.text && /* @__PURE__ */ React.createElement("div", { style: S.msgText }, m.text), /* @__PURE__ */ React.createElement(Reactions, { msg: m, meKey: session.key, onToggle: (emoji) => react(m, emoji) }), /* @__PURE__ */ React.createElement(Stamp, { m })));
  }), /* @__PURE__ */ React.createElement("div", { ref: endRef })), showDown && /* @__PURE__ */ React.createElement("button", { "data-role": "scroll-down", title: "Jump to the newest messages", style: S.scrollDown, onClick: jumpToBottom }, /* @__PURE__ */ React.createElement(ChevronDown, { size: 20 }))), editing && /* @__PURE__ */ React.createElement("div", { "data-role": "edit-banner", style: S.replyBanner }, /* @__PURE__ */ React.createElement(Pencil, { size: 14, style: { flexShrink: 0, color: ACCENT } }), /* @__PURE__ */ React.createElement("div", { style: { flex: 1, minWidth: 0 } }, /* @__PURE__ */ React.createElement("div", { style: S.replyBannerName }, "Editing message"), /* @__PURE__ */ React.createElement("div", { style: S.replyBannerText }, msgExcerpt(editing))), /* @__PURE__ */ React.createElement("button", { style: S.iconBtn, title: "Cancel edit", onClick: () => setEditing(null) }, /* @__PURE__ */ React.createElement(X, { size: 16 }))), replyTo && /* @__PURE__ */ React.createElement("div", { style: S.replyBanner }, /* @__PURE__ */ React.createElement(CornerUpLeft, { size: 14, style: { flexShrink: 0, color: ACCENT } }), /* @__PURE__ */ React.createElement("div", { style: { flex: 1, minWidth: 0 } }, /* @__PURE__ */ React.createElement("div", { style: S.replyBannerName }, "Replying to ", senderLabel(replyTo) || "message"), /* @__PURE__ */ React.createElement("div", { style: S.replyBannerText }, msgExcerpt(replyTo))), /* @__PURE__ */ React.createElement("button", { style: S.iconBtn, title: "Cancel reply", onClick: () => setReplyTo(null) }, /* @__PURE__ */ React.createElement(X, { size: 16 }))), /* @__PURE__ */ React.createElement(Composer, { me, onSend: send, editing, uploadImage, onPoll: () => setPollOpen(true), placeholder: "Message\u2026" }), pollOpen && /* @__PURE__ */ React.createElement(PollModal, { onClose: () => setPollOpen(false), onCreate: createPoll }), threadRoot && /* @__PURE__ */ React.createElement(ThreadModal, { root: threadRoot, items, byKey, me, onClose: () => setThreadRoot(null), onReply: (t, a, img) => postMessage(t, a, threadRoot, img), uploadImage, onOpenImage: setLightbox }), lightbox && lightbox.image && /* @__PURE__ */ React.createElement(Lightbox, { m: lightbox, onClose: () => setLightbox(null) }));
}
function MsgMenu({ mine, canEdit, isAdmin, hasThread, muted, pinned, menuUp, onClose, onReply, onEdit, onThread, onToggleMute, onTogglePin, onDelete, onReact }) {
  const [expanded, setExpanded] = useState(false);
  const item = (icon, label, onClick, danger) => /* @__PURE__ */ React.createElement(
    "button",
    {
      key: label,
      style: { ...S.menuItem, ...danger ? S.menuItemDanger : {} },
      onClick: (e) => {
        e.stopPropagation();
        onClose();
        onClick();
      }
    },
    icon,
    /* @__PURE__ */ React.createElement("span", null, label)
  );
  const emojiBtn = (emoji) => /* @__PURE__ */ React.createElement(
    "button",
    {
      key: emoji,
      "data-role": "react",
      title: `React ${emoji}`,
      style: S.reactBtn,
      onClick: (e) => {
        e.stopPropagation();
        onReact(emoji);
      }
    },
    emoji
  );
  return /* @__PURE__ */ React.createElement("div", { "data-role": "msg-menu", style: { ...S.menuWrap, ...mine ? S.menuMine : S.menuTheirs, ...menuUp ? S.menuUp : {} }, onClick: (e) => e.stopPropagation() }, /* @__PURE__ */ React.createElement("div", { style: S.reactBar }, QUICK_REACTIONS.map(emojiBtn), /* @__PURE__ */ React.createElement(
    "button",
    {
      "data-role": "react-more",
      title: expanded ? "Fewer reactions" : "More reactions",
      style: S.reactMore,
      onClick: (e) => {
        e.stopPropagation();
        setExpanded((v) => !v);
      }
    },
    /* @__PURE__ */ React.createElement(ChevronDown, { size: 17, style: { transform: expanded ? "rotate(180deg)" : "none" } })
  )), expanded && /* @__PURE__ */ React.createElement("div", { "data-role": "react-more-panel", style: S.reactMorePanel }, MORE_REACTIONS.map(emojiBtn)), /* @__PURE__ */ React.createElement("div", { style: S.menu }, item(/* @__PURE__ */ React.createElement(CornerUpLeft, { size: 15 }), "Reply", onReply), mine && canEdit && item(/* @__PURE__ */ React.createElement(Pencil, { size: 15 }), "Edit message", onEdit), hasThread && item(/* @__PURE__ */ React.createElement(MessageSquare, { size: 15 }), "View message thread", onThread), isAdmin && item(pinned ? /* @__PURE__ */ React.createElement(PinOff, { size: 15 }) : /* @__PURE__ */ React.createElement(Pin, { size: 15 }), pinned ? "Unpin message" : "Pin message", onTogglePin), !mine && item(muted ? /* @__PURE__ */ React.createElement(BellOff, { size: 15 }) : /* @__PURE__ */ React.createElement(Bell, { size: 15 }), muted ? "Unmute user" : "Mute user", onToggleMute), (mine || isAdmin) && item(/* @__PURE__ */ React.createElement(Trash2, { size: 15 }), "Delete message", onDelete, true)));
}
function PollCard({ m, meKey, onVote }) {
  const poll = m.poll;
  const votes = poll.votes && typeof poll.votes === "object" ? poll.votes : {};
  const who = (id) => Array.isArray(votes[id]) ? votes[id] : [];
  const voters = new Set(Object.values(votes).flatMap((v) => Array.isArray(v) ? v : [])).size;
  return /* @__PURE__ */ React.createElement("div", { "data-role": "poll", style: S.poll }, /* @__PURE__ */ React.createElement("div", { style: S.pollQuestion }, /* @__PURE__ */ React.createElement(BarChart3, { size: 14, style: { flexShrink: 0, marginTop: 3, color: ACCENT } }), /* @__PURE__ */ React.createElement("span", { style: S.msgText }, m.text)), /* @__PURE__ */ React.createElement("div", { style: S.pollHint }, poll.multi ? "Choose any number" : "Choose one"), poll.options.map((o) => {
    const n = who(o.id).length, mine = who(o.id).includes(meKey);
    const pct = voters ? Math.round(n / voters * 100) : 0;
    return /* @__PURE__ */ React.createElement(
      "button",
      {
        key: o.id,
        "data-role": "poll-option",
        "data-mine": mine ? "1" : "0",
        title: mine ? "Take back your vote" : "Vote for this",
        style: { ...S.pollOption, ...mine ? S.pollOptionMine : {} },
        onClick: (e) => {
          e.stopPropagation();
          onVote(o.id);
        }
      },
      /* @__PURE__ */ React.createElement("span", { style: { ...S.pollBar, width: pct + "%" } }),
      /* @__PURE__ */ React.createElement("span", { style: S.pollMark }, mine ? /* @__PURE__ */ React.createElement(Check, { size: 14, color: ACCENT }) : null),
      /* @__PURE__ */ React.createElement("span", { style: { ...S.pollText, ...S.msgText } }, o.text),
      /* @__PURE__ */ React.createElement("span", { "data-role": "poll-count", style: S.pollCount }, n, voters ? ` \xB7 ${pct}%` : "")
    );
  }), /* @__PURE__ */ React.createElement("div", { "data-role": "poll-total", style: S.pollTotal }, voters, " ", voters === 1 ? "voter" : "voters"));
}
function PollModal({ onClose, onCreate }) {
  const [question, setQuestion] = useState("");
  const [options, setOptions] = useState(["", ""]);
  const [multi, setMulti] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const filled = options.map((o) => o.trim()).filter(Boolean);
  const dup = new Set(filled.map((o) => o.toLowerCase())).size !== filled.length;
  const ready = question.trim() && filled.length >= 2 && !dup;
  const setOpt = (i, v) => setOptions((cur) => cur.map((o, j) => j === i ? v : o));
  const submit = async () => {
    if (!ready || busy) return;
    setBusy(true);
    setErr("");
    const r = await onCreate(question.trim(), filled, multi);
    setBusy(false);
    if (r === true) onClose();
    else setErr("Could not create the poll. Try again.");
  };
  return /* @__PURE__ */ React.createElement(Modal, { onClose, title: "Create a poll" }, /* @__PURE__ */ React.createElement("label", { style: S.label }, "Question"), /* @__PURE__ */ React.createElement("input", { "data-role": "poll-question", style: S.input, value: question, maxLength: 200, placeholder: "Where should we meet?", onChange: (e) => setQuestion(e.target.value) }), /* @__PURE__ */ React.createElement("label", { style: { ...S.label, marginTop: 12 } }, "Options"), /* @__PURE__ */ React.createElement("div", { style: { display: "flex", flexDirection: "column", gap: 8 } }, options.map((o, i) => /* @__PURE__ */ React.createElement("div", { key: i, style: { display: "flex", gap: 6, alignItems: "center" } }, /* @__PURE__ */ React.createElement("input", { "data-role": "poll-option-input", style: S.input, value: o, maxLength: 80, placeholder: `Option ${i + 1}`, onChange: (e) => setOpt(i, e.target.value) }), options.length > 2 && /* @__PURE__ */ React.createElement("button", { style: S.iconBtn, title: "Remove option", onClick: () => setOptions((cur) => cur.filter((_, j) => j !== i)) }, /* @__PURE__ */ React.createElement(X, { size: 16 }))))), options.length < 10 && /* @__PURE__ */ React.createElement("button", { "data-role": "poll-add-option", style: { ...S.ghost, textAlign: "left", color: ACCENT, padding: "8px 2px" }, onClick: () => setOptions((cur) => [...cur, ""]) }, "+ Add an option"), dup && /* @__PURE__ */ React.createElement("div", { style: S.error }, "Each option must be different."), /* @__PURE__ */ React.createElement("button", { style: { ...S.toggleRow, marginTop: 8 }, onClick: () => setMulti((v) => !v) }, /* @__PURE__ */ React.createElement("span", { style: { flex: 1, textAlign: "left" } }, "Allow more than one answer"), /* @__PURE__ */ React.createElement("span", { style: { ...S.pill, background: multi ? "#2dd4bf22" : "#ffffff14", color: multi ? ACCENT : "#9fb0bd" } }, multi ? "ON" : "OFF")), err && /* @__PURE__ */ React.createElement("div", { style: S.error }, err), /* @__PURE__ */ React.createElement("button", { "data-role": "poll-submit", style: { ...S.primary, marginTop: 14, opacity: ready ? 1 : 0.5 }, disabled: !ready || busy, onClick: submit }, busy ? "Posting\u2026" : "Post poll"));
}
function Reactions({ msg, meKey, onToggle }) {
  const shown = msg.reactions && typeof msg.reactions === "object" ? Object.entries(msg.reactions).filter(([, who]) => Array.isArray(who) && who.length) : [];
  if (!shown.length) return null;
  return /* @__PURE__ */ React.createElement("div", { style: S.reactionRow }, shown.map(([emoji, who]) => /* @__PURE__ */ React.createElement(
    "button",
    {
      key: emoji,
      "data-role": "reaction",
      title: `React ${emoji}`,
      style: { ...S.reactionChip, ...who.includes(meKey) ? S.reactionChipMine : {} },
      onClick: (e) => {
        e.stopPropagation();
        onToggle(emoji);
      }
    },
    emoji,
    /* @__PURE__ */ React.createElement("span", { style: S.reactionCount }, who.length)
  )));
}
function ReplyPreview({ replyTo, byKey, mutedSet, revealed, onReveal }) {
  const parent = byKey.get(replyTo.key);
  const hiddenMuted = !!parent && mutedSet.has(parent.author) && !revealed.has(replyTo.key);
  return /* @__PURE__ */ React.createElement(
    "div",
    {
      "data-role": "reply-preview",
      "data-muted": hiddenMuted ? "1" : "0",
      style: { ...S.replyPreview, ...hiddenMuted ? S.replyPreviewMuted : {} },
      onClick: hiddenMuted ? () => onReveal(replyTo.key) : void 0,
      title: hiddenMuted ? "Show the muted message" : void 0
    },
    /* @__PURE__ */ React.createElement(CornerUpLeft, { size: 13, style: { flexShrink: 0, marginTop: 1 } }),
    /* @__PURE__ */ React.createElement("div", { style: { flex: 1, minWidth: 0 } }, !parent ? /* @__PURE__ */ React.createElement("div", { style: { ...S.replyPreviewName, color: MUTED, fontStyle: "italic" } }, "Deleted") : hiddenMuted ? /* @__PURE__ */ React.createElement("div", { style: { ...S.replyPreviewName, color: MUTED } }, "Muted \u2014 tap to show") : /* @__PURE__ */ React.createElement("div", { style: S.replyPreviewName }, senderLabel(parent)), parent && !hiddenMuted && /* @__PURE__ */ React.createElement("div", { style: S.replyPreviewText }, msgExcerpt(parent)))
  );
}
function ThreadModal({ root, items, byKey, me, onClose, onReply, uploadImage, onOpenImage }) {
  const chain = [];
  const seen = /* @__PURE__ */ new Set([root._key]);
  let frontier = [root._key];
  while (frontier.length) {
    const next = [];
    for (const fk of frontier) for (const m of items) {
      if (m.replyTo && m.replyTo.key === fk && !seen.has(m._key)) {
        seen.add(m._key);
        chain.push(m);
        next.push(m._key);
      }
    }
    frontier = next;
  }
  const all = [root, ...chain].sort((a, b) => a.ts - b.ts);
  return /* @__PURE__ */ React.createElement(Modal, { onClose, title: "Message thread" }, /* @__PURE__ */ React.createElement("div", { style: { display: "flex", flexDirection: "column", gap: 8, maxHeight: "52vh", overflowY: "auto" } }, all.map((m, i) => /* @__PURE__ */ React.createElement("div", { key: m.id, style: { ...S.reply, ...i === 0 ? S.threadRoot : {} } }, /* @__PURE__ */ React.createElement("div", { style: S.bubbleHead }, /* @__PURE__ */ React.createElement("span", { style: { color: SENDER, fontWeight: 600, fontSize: 12 } }, m.anon && /* @__PURE__ */ React.createElement(EyeOff, { size: 10, style: { verticalAlign: -1, marginRight: 3 } }), senderLabel(m)), i === 0 && /* @__PURE__ */ React.createElement("span", { style: { ...S.pill, background: "#2dd4bf22", color: ACCENT, marginLeft: "auto" } }, "ORIGINAL")), m.replyTo && /* @__PURE__ */ React.createElement("div", { style: { fontSize: 11, color: MUTED, marginBottom: 2 } }, "\u21A9 ", (() => {
    const par = byKey && byKey.get(m.replyTo.key);
    return par ? senderLabel(par) : "Deleted";
  })()), m.image && /* @__PURE__ */ React.createElement(MsgImage, { img: m.image, maxW: 220, onOpen: () => onOpenImage(m) }), m.text && /* @__PURE__ */ React.createElement("div", { style: { ...S.msgText, fontSize: 14 } }, m.poll ? "\u{1F4CA} " : "", m.text), /* @__PURE__ */ React.createElement(Stamp, { m })))), /* @__PURE__ */ React.createElement("div", { style: { marginTop: 10 } }, /* @__PURE__ */ React.createElement(Composer, { me, onSend: (t, a, img) => onReply(t, a, img), uploadImage, placeholder: "Reply in this thread\u2026" })));
}
function Forum({ session, group, me, isAdmin, mutes }) {
  const prefix = postPrefix(group.id);
  const [items, reload, mutate] = useItems(prefix, 3e3);
  const [composing, setComposing] = useState(false);
  const [shown, setShown] = useState(40);
  const addLocal = useCallback((p) => mutate((cur) => cur.some((x) => x._key === p._key) ? null : [...cur, p].sort((a, b) => a.ts - b.ts)), [mutate]);
  const replaceLocal = useCallback((key, p) => mutate((cur) => {
    const i = cur.findIndex((x) => x._key === key);
    if (i < 0) return null;
    const next = cur.slice();
    next[i] = p;
    return next;
  }), [mutate]);
  const dropLocal = useCallback((key) => mutate((cur) => {
    const next = cur.filter((p) => p._key !== key);
    return next.length === cur.length ? null : next;
  }), [mutate]);
  const post = async (title, body, anon) => {
    const r = await postCreate(session, group.id, title, body, anon);
    if (r && r.ok && r.post) addLocal({ ...r.post, _key: r.key });
    reload();
  };
  const del = async (p) => {
    const r = await postDelete(session, group.id, p._key);
    if (r && r.ok) dropLocal(p._key);
    reload();
  };
  const edit = async (p, title, body) => {
    const r = await postEdit(session, group.id, p._key, title, body);
    if (r && r.ok && r.post) replaceLocal(p._key, { ...r.post, _key: p._key });
    reload();
    return !!(r && r.ok);
  };
  const editReply = async (p, rid, text) => {
    const r = await postEditReply(session, group.id, p._key, rid, text);
    if (r && r.ok && r.post) replaceLocal(p._key, { ...r.post, _key: p._key });
    reload();
    return !!(r && r.ok);
  };
  const addReply = async (p, text, anon) => {
    const r = await postReply(session, group.id, p._key, text, anon);
    if (r && r.ok && r.post) replaceLocal(p._key, { ...r.post, _key: p._key });
    reload();
  };
  const delReply = async (p, rid) => {
    const r = await postDeleteReply(session, group.id, p._key, rid);
    if (r && r.ok && r.post) replaceLocal(p._key, { ...r.post, _key: p._key });
    reload();
  };
  const mutedSet = new Set(mutes || []);
  const sorted = items.filter((p) => !mutedSet.has(p.author)).sort((a, b) => b.ts - a.ts);
  const visible = sorted.slice(0, shown);
  return /* @__PURE__ */ React.createElement("div", { style: S.chatArea }, /* @__PURE__ */ React.createElement("div", { style: S.feed }, sorted.length === 0 && /* @__PURE__ */ React.createElement("div", { style: S.empty }, /* @__PURE__ */ React.createElement(MapPin, { size: 28, style: { opacity: 0.5 } }), /* @__PURE__ */ React.createElement("p", { style: S.muted }, "No posts yet. Share something with the forum.")), visible.map((p) => /* @__PURE__ */ React.createElement(PostCard, { key: p.id, post: p, session, me, isAdmin, onDelete: () => del(p), onEdit: (t, b) => edit(p, t, b), onEditReply: (rid, t) => editReply(p, rid, t), onReply: (t, a) => addReply(p, t, a), onDeleteReply: (rid) => delReply(p, rid) })), visible.length < sorted.length && /* @__PURE__ */ React.createElement("button", { "data-role": "show-earlier", style: S.showEarlier, onClick: () => setShown(shown + 40) }, "Show older posts (", sorted.length - visible.length, ")")), /* @__PURE__ */ React.createElement("div", { style: S.composer }, /* @__PURE__ */ React.createElement("button", { style: S.primary, onClick: () => setComposing(true) }, /* @__PURE__ */ React.createElement(Plus, { size: 18 }), " New post")), composing && /* @__PURE__ */ React.createElement(PostComposer, { me, onClose: () => setComposing(false), onPost: (t, b, a) => {
    post(t, b, a);
    setComposing(false);
  } }));
}
function PostCard({ post, session, me, isAdmin, onDelete, onEdit, onEditReply, onReply, onDeleteReply }) {
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(null);
  const mine = post.author === session.key;
  const replies = post.replies || [];
  return /* @__PURE__ */ React.createElement("div", { style: S.post, className: "reveal" }, /* @__PURE__ */ React.createElement("div", { style: S.bubbleHead }, /* @__PURE__ */ React.createElement("span", { style: { color: post.anon ? "#2dd4bf" : "#7dd3fc", fontWeight: 600 } }, post.anon && /* @__PURE__ */ React.createElement(EyeOff, { size: 11, style: { verticalAlign: -1, marginRight: 3 } }), senderLabel(post)), mine && /* @__PURE__ */ React.createElement("button", { "data-role": "post-edit", style: { ...S.miniDel, marginLeft: "auto" }, title: "Edit post", onClick: () => setEditing("post") }, /* @__PURE__ */ React.createElement(Pencil, { size: 12 })), (isAdmin || mine) && /* @__PURE__ */ React.createElement("button", { "data-role": "post-delete", style: { ...S.miniDel, ...mine ? { marginLeft: 0 } : {} }, title: "Delete post", onClick: onDelete }, /* @__PURE__ */ React.createElement(Trash2, { size: 12 }))), post.title && /* @__PURE__ */ React.createElement("div", { style: S.postTitle }, post.title), /* @__PURE__ */ React.createElement("div", { style: { ...S.msgText, color: "#cdd9e1" } }, post.text), /* @__PURE__ */ React.createElement(Stamp, { m: post }), /* @__PURE__ */ React.createElement("button", { style: S.replyToggle, onClick: () => setOpen((o) => !o) }, replies.length, " repl", replies.length === 1 ? "y" : "ies", " ", open ? "\u25B4" : "\u25BE"), open && /* @__PURE__ */ React.createElement("div", { style: S.replyZone }, replies.map((r) => {
    const rmine = r.author === session.key;
    return /* @__PURE__ */ React.createElement("div", { key: r.id, style: S.reply }, /* @__PURE__ */ React.createElement("div", { style: S.bubbleHead }, /* @__PURE__ */ React.createElement("span", { style: { color: r.anon ? "#2dd4bf" : "#7dd3fc", fontWeight: 600, fontSize: 12 } }, r.anon && /* @__PURE__ */ React.createElement(EyeOff, { size: 10, style: { verticalAlign: -1, marginRight: 3 } }), senderLabel(r)), rmine && /* @__PURE__ */ React.createElement("button", { "data-role": "reply-edit", style: { ...S.miniDel, marginLeft: "auto" }, title: "Edit reply", onClick: () => setEditing(r.id) }, /* @__PURE__ */ React.createElement(Pencil, { size: 11 })), (isAdmin || rmine) && /* @__PURE__ */ React.createElement("button", { style: { ...S.miniDel, ...rmine ? { marginLeft: 0 } : {} }, title: "Delete reply", onClick: () => onDeleteReply(r.id) }, /* @__PURE__ */ React.createElement(Trash2, { size: 11 }))), /* @__PURE__ */ React.createElement("div", { style: { ...S.msgText, fontSize: 14 } }, r.text), /* @__PURE__ */ React.createElement(Stamp, { m: r }));
  }), /* @__PURE__ */ React.createElement(Composer, { me, onSend: (t, a) => onReply(t, a), placeholder: "Add a reply\u2026" })), editing === "post" && /* @__PURE__ */ React.createElement(EditPostModal, { post, onClose: () => setEditing(null), onSave: onEdit }), editing && editing !== "post" && (() => {
    const r = replies.find((x) => x.id === editing);
    return r ? /* @__PURE__ */ React.createElement(EditPostModal, { reply: r, onClose: () => setEditing(null), onSave: (_t, text) => onEditReply(r.id, text) }) : null;
  })());
}
function EditPostModal({ post, reply, onClose, onSave }) {
  const item = post || reply;
  const [title, setTitle] = useState(post ? post.title || "" : "");
  const [body, setBody] = useState(item.text || "");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const save = async () => {
    if (!body.trim() || busy) return;
    setBusy(true);
    setErr("");
    const ok = await onSave(title.trim(), body.trim());
    setBusy(false);
    if (ok) onClose();
    else setErr("Could not save the change. Try again.");
  };
  return /* @__PURE__ */ React.createElement(Modal, { onClose, title: post ? "Edit forum post" : "Edit reply" }, post && /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement("label", { style: S.label }, "Title (optional)"), /* @__PURE__ */ React.createElement("input", { "data-role": "edit-title", style: S.input, value: title, onChange: (e) => setTitle(e.target.value), maxLength: 80 })), /* @__PURE__ */ React.createElement("label", { style: { ...S.label, marginTop: post ? 10 : 0 } }, post ? "What's happening?" : "Reply"), /* @__PURE__ */ React.createElement("textarea", { "data-role": "edit-body", style: { ...S.input, minHeight: 90, resize: "vertical" }, value: body, onChange: (e) => setBody(e.target.value) }), /* @__PURE__ */ React.createElement("p", { style: { ...S.muted, marginTop: 8 } }, item.anon ? "Posted anonymously \u2014 it stays anonymous." : "Posted as " + (item.authorName || "you") + "."), err && /* @__PURE__ */ React.createElement("div", { style: S.error }, err), /* @__PURE__ */ React.createElement("button", { "data-role": "edit-save", style: { ...S.primary, marginTop: 12, opacity: body.trim() ? 1 : 0.5 }, disabled: !body.trim() || busy, onClick: save }, busy ? "Saving\u2026" : "Save"));
}
function PostComposer({ me, onClose, onPost }) {
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [anonOverride, setAnonOverride] = useState(null);
  const anon = !!anonOverride;
  return /* @__PURE__ */ React.createElement(Modal, { onClose, title: "New forum post" }, /* @__PURE__ */ React.createElement("label", { style: S.label }, "Title (optional)"), /* @__PURE__ */ React.createElement("input", { style: S.input, value: title, onChange: (e) => setTitle(e.target.value), placeholder: "Lost cat, recommendation, alert\u2026", maxLength: 80 }), /* @__PURE__ */ React.createElement("label", { style: { ...S.label, marginTop: 10 } }, "What's happening?"), /* @__PURE__ */ React.createElement("textarea", { style: { ...S.input, minHeight: 90, resize: "vertical" }, value: body, onChange: (e) => setBody(e.target.value) }), /* @__PURE__ */ React.createElement("button", { style: { ...S.toggleRow, marginTop: 12 }, onClick: () => setAnonOverride(!anon) }, anon ? /* @__PURE__ */ React.createElement(EyeOff, { size: 16 }) : /* @__PURE__ */ React.createElement(Eye, { size: 16 }), /* @__PURE__ */ React.createElement("span", { style: { flex: 1, textAlign: "left" } }, anon ? "Posting anonymously" : "Posting as " + me.username), /* @__PURE__ */ React.createElement("span", { style: { ...S.pill, background: anon ? "#2dd4bf22" : "#ffffff14", color: anon ? "#2dd4bf" : "#9fb0bd" } }, anon ? "ANON" : "NAMED")), /* @__PURE__ */ React.createElement("button", { style: { ...S.primary, marginTop: 14, opacity: body.trim() ? 1 : 0.5 }, disabled: !body.trim(), onClick: () => onPost(title.trim(), body.trim(), anon) }, "Post"));
}
function InviteModal({ group, session, onClose, onChange }) {
  const base = `${window.location.origin}${window.location.pathname}`;
  const [mode, setMode] = useState("reusable");
  const [once, setOnce] = useState(group.inviteOnce || null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState("");
  const copy = async (which, text) => {
    await copyText(text);
    setCopied(which);
    setTimeout(() => setCopied(""), 1500);
  };
  const genOnce = async () => {
    setBusy(true);
    const r = await api.post("/api/group/invite", { key: session.key, sessionId: session.sessionId, gid: group.id });
    setBusy(false);
    if (r && r.ok) {
      setOnce(r.code);
      if (onChange) onChange();
    }
  };
  const reusableLink = `${base}#join=${group.invite}`;
  const onceLink = once ? `${base}#join=${once}` : "";
  const codeBlock = (which, link) => /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement("div", { style: { display: "flex", justifyContent: "center", margin: "8px 0 14px" } }, /* @__PURE__ */ React.createElement(QRCodeView, { text: link, size: 190 })), /* @__PURE__ */ React.createElement("div", { style: S.linkBox }, /* @__PURE__ */ React.createElement(Link2, { size: 16, style: { flexShrink: 0 } }), /* @__PURE__ */ React.createElement("span", { style: { flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: 13 } }, link), /* @__PURE__ */ React.createElement("button", { style: S.iconBtn, title: "Copy link", onClick: () => copy(which, link) }, copied === which ? /* @__PURE__ */ React.createElement(Check, { size: 16, color: "#2dd4bf" }) : /* @__PURE__ */ React.createElement(Copy, { size: 16 }))));
  return /* @__PURE__ */ React.createElement(Modal, { onClose, title: "Invite people" }, /* @__PURE__ */ React.createElement("div", { style: S.segment }, /* @__PURE__ */ React.createElement("button", { style: { ...S.segBtn, ...mode === "reusable" ? S.segBtnActive : {} }, onClick: () => setMode("reusable") }, "Indefinite link"), /* @__PURE__ */ React.createElement("button", { style: { ...S.segBtn, ...mode === "once" ? S.segBtnActive : {} }, onClick: () => setMode("once") }, "One-time link")), mode === "reusable" ? /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement("p", { style: { ...S.muted, textAlign: "center" } }, "Anyone with this link can join, as many times as you like."), codeBlock("reusable", reusableLink), /* @__PURE__ */ React.createElement("p", { style: { ...S.muted, textAlign: "center", marginTop: 10 } }, "Invite code: ", /* @__PURE__ */ React.createElement("b", null, group.invite))) : /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement("p", { style: { ...S.muted, textAlign: "center" } }, "This link works ", /* @__PURE__ */ React.createElement("b", null, "once"), " \u2014 it stops working as soon as one person joins."), once ? /* @__PURE__ */ React.createElement(React.Fragment, null, codeBlock("once", onceLink), /* @__PURE__ */ React.createElement("p", { style: { ...S.muted, textAlign: "center", marginTop: 10 } }, "Invite code: ", /* @__PURE__ */ React.createElement("b", null, once))) : /* @__PURE__ */ React.createElement("div", { style: S.empty }, /* @__PURE__ */ React.createElement(QrCode, { size: 28, style: { opacity: 0.5 } }), /* @__PURE__ */ React.createElement("p", { style: S.muted }, "No one-time link yet.")), /* @__PURE__ */ React.createElement("button", { style: { ...S.secondaryFull, marginTop: 12 }, disabled: busy, onClick: genOnce }, /* @__PURE__ */ React.createElement(Plus, { size: 16 }), " ", busy ? "Creating\u2026" : once ? "Generate a new one-time link" : "Create one-time link")));
}
function AdminModal({ session, group, isOwner, onClose, onChange, onDeleted }) {
  const members = Object.entries(group.members);
  const [confirmDel, setConfirmDel] = useState(false);
  const [busyDel, setBusyDel] = useState(false);
  const banUser = async (targetKey) => {
    await api.post("/api/group/ban", { key: session.key, sessionId: session.sessionId, gid: group.id, targetKey });
    onChange();
  };
  const removeUser = async (targetKey) => {
    if (targetKey === group.ownerKey) return;
    await api.post("/api/group/remove", { key: session.key, sessionId: session.sessionId, gid: group.id, targetKey });
    onChange();
  };
  const toggleAdmin = async (targetKey) => {
    await api.post("/api/group/toggleadmin", { key: session.key, sessionId: session.sessionId, gid: group.id, targetKey });
    onChange();
  };
  return /* @__PURE__ */ React.createElement(Modal, { onClose, title: "Manage members" }, /* @__PURE__ */ React.createElement("p", { style: S.muted }, "Admins can remove members & delete messages. ", isOwner ? "As owner, you can permanently ban." : "Only the owner can permanently ban."), /* @__PURE__ */ React.createElement("div", { style: { marginTop: 10, display: "flex", flexDirection: "column", gap: 8 } }, members.map(([mKey, info]) => {
    const isAdm = (group.admins || []).includes(mKey);
    const isOwn = mKey === group.ownerKey;
    return /* @__PURE__ */ React.createElement("div", { key: mKey, style: S.memberRow }, /* @__PURE__ */ React.createElement("div", { style: S.groupAvatar }, (info.username || "?").slice(0, 1).toUpperCase()), /* @__PURE__ */ React.createElement("div", { style: { flex: 1 } }, /* @__PURE__ */ React.createElement("div", { style: { fontWeight: 600 } }, info.username || "(no name yet)", " ", mKey === session.key && "(you)"), /* @__PURE__ */ React.createElement("div", { style: S.muted }, isOwn ? "Owner" : isAdm ? "Admin" : "Member")), !isOwn && /* @__PURE__ */ React.createElement(React.Fragment, null, isOwner && /* @__PURE__ */ React.createElement("button", { style: S.miniBtn, title: "Toggle admin", onClick: () => toggleAdmin(mKey) }, /* @__PURE__ */ React.createElement(Crown, { size: 14, color: isAdm ? "#fbbf24" : "#6b7a85" })), /* @__PURE__ */ React.createElement("button", { style: S.miniBtn, title: "Remove (can rejoin)", onClick: () => removeUser(mKey) }, /* @__PURE__ */ React.createElement(UserMinus, { size: 14, color: "#f59e0b" })), isOwner && /* @__PURE__ */ React.createElement("button", { style: S.miniBtn, title: "Ban permanently", onClick: () => banUser(mKey) }, /* @__PURE__ */ React.createElement(Ban, { size: 14, color: "#f87171" }))));
  })), isOwner && /* @__PURE__ */ React.createElement("div", { style: S.dangerZone }, /* @__PURE__ */ React.createElement("div", { style: { fontWeight: 700, color: "#f87171", marginBottom: 6 } }, "Danger zone"), !confirmDel ? /* @__PURE__ */ React.createElement("button", { style: S.dangerBtn, onClick: () => setConfirmDel(true) }, /* @__PURE__ */ React.createElement(Trash2, { size: 15 }), " Delete this community") : /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement("p", { style: { ...S.muted, marginBottom: 8 } }, "This permanently deletes ", /* @__PURE__ */ React.createElement("b", null, group.name), " and all its messages and posts for everyone. This can't be undone."), /* @__PURE__ */ React.createElement("div", { style: { display: "flex", gap: 8 } }, /* @__PURE__ */ React.createElement("button", { style: { ...S.secondaryFull, flex: 1 }, disabled: busyDel, onClick: () => setConfirmDel(false) }, "Cancel"), /* @__PURE__ */ React.createElement("button", { style: { ...S.dangerBtn, flex: 1 }, disabled: busyDel, onClick: async () => {
    setBusyDel(true);
    const r = await api.post("/api/group/delete", { key: session.key, sessionId: session.sessionId, gid: group.id });
    setBusyDel(false);
    if (r && r.ok) {
      onClose();
      onDeleted();
    }
  } }, busyDel ? "Deleting\u2026" : "Yes, delete forever")))));
}
function Modal({ title, children, onClose }) {
  return /* @__PURE__ */ React.createElement("div", { style: S.modalWrap, onClick: onClose }, /* @__PURE__ */ React.createElement("div", { style: S.modal, className: "sheet", onClick: (e) => e.stopPropagation() }, /* @__PURE__ */ React.createElement("div", { style: S.modalHead }, /* @__PURE__ */ React.createElement("span", { style: { fontWeight: 700 } }, title), /* @__PURE__ */ React.createElement("button", { style: S.iconBtn, onClick: onClose }, /* @__PURE__ */ React.createElement(X, { size: 18 }))), children));
}
function Stamp({ m }) {
  return /* @__PURE__ */ React.createElement("div", { "data-role": "msg-stamp", style: S.stamp }, m.editedAt && /* @__PURE__ */ React.createElement("span", { "data-role": "edited", title: "Edited " + fmtStamp(m.editedAt) }, "edited \xB7 "), fmtStamp(m.ts));
}
function fmtStamp(ts) {
  const d = new Date(ts);
  const date = d.toLocaleDateString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric" });
  const time = d.toLocaleTimeString("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" });
  return `${date} \xB7 ${time} EST`;
}
const BG = "#0b0f14", PANEL = "#11171f", PANEL2 = "#161e28", LINE = "#1f2a36", TEXT = "#e8eef2", MUTED = "#7b8a96", ACCENT = "#2dd4bf", SENDER = "#9fc3d6";
const S = {
  root: { fontFamily: "'Outfit', system-ui, sans-serif", background: BG, color: TEXT, height: "100vh", maxWidth: 480, margin: "0 auto", display: "flex", flexDirection: "column", position: "relative", overflow: "hidden" },
  screen: { display: "flex", flexDirection: "column", height: "100%" },
  center: { display: "flex", alignItems: "center", justifyContent: "center", height: "100%", padding: 20 },
  card: { background: PANEL, border: `1px solid ${LINE}`, borderRadius: 20, padding: 24, width: "100%", maxWidth: 400 },
  brand: { fontFamily: "'Fraunces', serif", fontSize: 26, fontWeight: 600, marginBottom: 6 },
  sub: { color: MUTED, fontSize: 14, marginBottom: 18 },
  label: { fontSize: 12, textTransform: "uppercase", letterSpacing: 1, color: MUTED, display: "block", marginBottom: 6 },
  input: { width: "100%", background: PANEL2, border: `1px solid ${LINE}`, color: TEXT, borderRadius: 12, padding: "12px 14px", fontSize: 15, outline: "none", boxSizing: "border-box", fontFamily: "inherit" },
  primary: { width: "100%", background: ACCENT, color: "#04201d", border: "none", borderRadius: 12, padding: "13px", fontWeight: 700, fontSize: 15, cursor: "pointer", display: "flex", gap: 8, alignItems: "center", justifyContent: "center" },
  secondary: { flex: 1, background: PANEL2, color: TEXT, border: `1px solid ${LINE}`, borderRadius: 12, padding: "13px", fontWeight: 600, cursor: "pointer", display: "flex", gap: 8, alignItems: "center", justifyContent: "center" },
  secondaryFull: { width: "100%", background: PANEL2, color: TEXT, border: `1px solid ${LINE}`, borderRadius: 12, padding: "13px", fontWeight: 600, cursor: "pointer", display: "flex", gap: 8, alignItems: "center", justifyContent: "center" },
  ghost: { width: "100%", background: "transparent", color: MUTED, border: "none", padding: 10, cursor: "pointer", marginTop: 6 },
  toggleRow: { width: "100%", display: "flex", alignItems: "center", gap: 10, background: PANEL2, border: `1px solid ${LINE}`, borderRadius: 12, padding: "11px 13px", color: TEXT, cursor: "pointer", fontSize: 14 },
  pill: { fontSize: 11, fontWeight: 700, padding: "3px 8px", borderRadius: 20 },
  groupHeader: { display: "grid", gridTemplateColumns: "1fr auto 1fr", alignItems: "center", gap: 6, padding: "14px 14px 14px 8px", borderBottom: `1px solid ${LINE}`, background: PANEL },
  memberCountBtn: { display: "inline-flex", alignItems: "center", gap: 5, background: "transparent", border: `1px solid ${LINE}`, color: MUTED, borderRadius: 20, padding: "4px 10px", fontSize: 12, cursor: "pointer", fontFamily: "inherit", whiteSpace: "nowrap" },
  appHeader: { display: "flex", alignItems: "center", gap: 6, padding: "14px", borderBottom: `1px solid ${LINE}`, background: PANEL },
  iconBtn: { background: "transparent", border: "none", color: TEXT, cursor: "pointer", padding: 6, borderRadius: 8, display: "flex" },
  tabs: { display: "flex", borderBottom: `1px solid ${LINE}`, background: PANEL },
  tab: { flex: 1, background: "transparent", border: "none", borderBottom: "2px solid transparent", color: MUTED, padding: "13px", cursor: "pointer", display: "flex", gap: 7, alignItems: "center", justifyContent: "center", fontWeight: 600, fontSize: 14 },
  tabActive: { color: ACCENT, borderBottomColor: ACCENT },
  scroll: { flex: 1, overflowY: "auto", padding: 14, display: "flex", flexDirection: "column", gap: 10 },
  chatArea: { position: "relative", flex: 1, display: "flex", flexDirection: "column", minHeight: 0 },
  messages: { flex: 1, overflowY: "auto", padding: 12, display: "flex", flexDirection: "column", gap: 8 },
  searchBar: { display: "flex", alignItems: "center", gap: 8, padding: "9px 14px", borderBottom: `1px solid ${LINE}`, background: PANEL },
  searchInput: { flex: 1, background: PANEL2, border: `1px solid ${LINE}`, color: TEXT, borderRadius: 20, padding: "8px 14px", outline: "none", fontSize: 14, fontFamily: "inherit" },
  feed: { flex: 1, overflowY: "auto", padding: 14, display: "flex", flexDirection: "column", gap: 12 },
  bubbleRow: { display: "flex" },
  // A message row is its own stacking context (the `.reveal` animation), which
  // traps the absolutely-positioned menu's z-index. While a menu is open we lift
  // the entire row so the following message can never paint over the menu.
  bubbleRowActive: { position: "relative", zIndex: 40 },
  // Telegram-style: bubbles use most of the width, and there are exactly two
  // message colors — the viewer's own (#123f38) and everybody else's (PANEL2).
  bubble: { position: "relative", maxWidth: "92%", background: PANEL2, border: `1px solid ${LINE}`, borderRadius: 16, borderBottomLeftRadius: 5, padding: "9px 13px", fontSize: 15, lineHeight: 1.4, boxShadow: "0 1px 2px rgba(0,0,0,.35)" },
  bubbleMine: { background: "#123f38", border: "1px solid #1d5a50", borderBottomLeftRadius: 16, borderBottomRightRadius: 5 },
  bubbleHead: { display: "flex", alignItems: "center", gap: 8, marginBottom: 3, fontSize: 12 },
  // Keep the writer's line breaks, and wrap long words instead of overflowing.
  msgText: { whiteSpace: "pre-wrap", overflowWrap: "anywhere" },
  stamp: { fontSize: 10, color: MUTED, textAlign: "right", marginTop: 3, letterSpacing: 0.2 },
  systemMsg: { alignSelf: "center", fontSize: 12, color: MUTED, background: PANEL2, borderRadius: 20, padding: "4px 12px", margin: "2px 0" },
  miniDel: { background: "transparent", border: "none", color: "#6b7a85", cursor: "pointer", padding: 2, display: "flex", marginLeft: "auto" },
  // The wrapper positions the menu (quick reactions + items) and flips it above
  // the bubble near the bottom of the feed, where a downward menu would be
  // clipped by the feed's edge and covered by the composer.
  menuWrap: { position: "absolute", top: 24, zIndex: 30, minWidth: 178, display: "flex", flexDirection: "column", gap: 4 },
  menuUp: { top: "auto", bottom: 24 },
  menu: { background: "#0f1620", border: `1px solid ${LINE}`, borderRadius: 12, padding: 4, boxShadow: "0 12px 32px rgba(0,0,0,.55)" },
  reactBar: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 1, background: "#0f1620", border: `1px solid ${LINE}`, borderRadius: 12, padding: "3px 5px", boxShadow: "0 12px 32px rgba(0,0,0,.55)" },
  reactBtn: { background: "transparent", border: "none", cursor: "pointer", fontSize: 19, lineHeight: 1, padding: "3px 4px", borderRadius: 8, fontFamily: "inherit" },
  reactMore: { display: "flex", alignItems: "center", justifyContent: "center", background: "transparent", border: "none", color: MUTED, cursor: "pointer", padding: "3px 4px", borderRadius: 8 },
  reactMorePanel: { display: "grid", gridTemplateColumns: "repeat(5, 1fr)", gap: 1, background: "#0f1620", border: `1px solid ${LINE}`, borderRadius: 12, padding: 4, boxShadow: "0 12px 32px rgba(0,0,0,.55)" },
  reactionRow: { display: "flex", flexWrap: "wrap", gap: 4, marginTop: 5 },
  reactionChip: { display: "inline-flex", alignItems: "center", gap: 4, background: "rgba(255,255,255,.07)", border: `1px solid ${LINE}`, borderRadius: 20, padding: "1px 8px", fontSize: 13, lineHeight: 1.5, cursor: "pointer", fontFamily: "inherit", color: TEXT },
  reactionChipMine: { borderColor: ACCENT, background: "rgba(45,212,191,.15)" },
  reactionCount: { fontSize: 11, color: MUTED, fontWeight: 700 },
  // Anchor the menu to whichever edge the bubble is aligned to, so it always
  // grows inward. A short left-aligned message leaves almost no room to its
  // left, and a right-anchored 178px menu would run off the screen's left edge.
  menuMine: { right: 4 },
  menuTheirs: { left: 4 },
  menuItem: { display: "flex", alignItems: "center", gap: 9, width: "100%", background: "transparent", border: "none", color: TEXT, padding: "9px 10px", borderRadius: 8, cursor: "pointer", fontSize: 14, textAlign: "left", fontFamily: "inherit" },
  menuItemDanger: { color: "#f87171" },
  mutedBubble: { borderStyle: "dashed", opacity: 0.92 },
  showBtn: { background: "transparent", border: `1px solid ${LINE}`, color: ACCENT, cursor: "pointer", padding: "2px 9px", borderRadius: 20, fontSize: 11, marginLeft: "auto", fontFamily: "inherit" },
  // Translucent so the quote block is derived from whichever of the two
  // message colors it sits on — no third message surface color.
  replyPreview: { display: "flex", gap: 6, alignItems: "flex-start", background: "rgba(255,255,255,.06)", borderLeft: `3px solid ${ACCENT}`, borderRadius: 8, padding: "6px 9px", margin: "2px 0 5px" },
  replyPreviewMuted: { borderLeftColor: MUTED, cursor: "pointer" },
  replyPreviewName: { fontSize: 12, fontWeight: 700, color: ACCENT, lineHeight: 1.25 },
  replyPreviewText: { fontSize: 12, color: MUTED, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" },
  replyBanner: { display: "flex", gap: 8, alignItems: "center", padding: "9px 14px", background: PANEL, borderTop: `1px solid ${LINE}` },
  replyBannerName: { fontSize: 12, fontWeight: 700, color: ACCENT },
  replyBannerText: { fontSize: 12, color: MUTED, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" },
  threadRoot: { borderLeft: `3px solid ${ACCENT}` },
  segment: { display: "flex", gap: 4, padding: 4, background: PANEL2, border: `1px solid ${LINE}`, borderRadius: 12, marginBottom: 12 },
  segBtn: { flex: 1, background: "transparent", border: "none", color: MUTED, padding: "9px 6px", borderRadius: 9, cursor: "pointer", fontWeight: 600, fontSize: 13, fontFamily: "inherit" },
  segBtnActive: { background: PANEL, color: TEXT },
  // Bottom-aligned, so the icons and send button stay put while the box grows upward.
  composer: { position: "relative", display: "flex", gap: 8, padding: "10px 12px 10px 8px", borderTop: `1px solid ${LINE}`, background: PANEL, alignItems: "flex-end" },
  // A circle at the left of the box, bottom-aligned with it (the row grows upward).
  composerPlus: { position: "relative", flexShrink: 0, width: 36, height: 36, marginBottom: 2, borderRadius: "50%", background: PANEL2, border: `1px solid ${LINE}`, color: "#9fb0bd", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", padding: 0 },
  anonBadge: { position: "absolute", top: -3, right: -3, width: 15, height: 15, borderRadius: "50%", background: ACCENT, color: "#04201d", display: "flex", alignItems: "center", justifyContent: "center" },
  composerMenu: { position: "absolute", left: 8, bottom: "calc(100% + 4px)", zIndex: 40, minWidth: 210, background: "#0f1620", border: `1px solid ${LINE}`, borderRadius: 14, padding: 4, boxShadow: "0 12px 32px rgba(0,0,0,.55)", display: "flex", flexDirection: "column" },
  emojiPanel: { position: "absolute", bottom: "calc(100% + 4px)", left: 8, right: 8, zIndex: 40, display: "grid", gridTemplateColumns: "repeat(8, 1fr)", gap: 2, padding: 8, background: "#0f1620", border: `1px solid ${LINE}`, borderRadius: 14, boxShadow: "0 12px 32px rgba(0,0,0,.55)", maxHeight: 200, overflowY: "auto" },
  emojiBtn: { background: "transparent", border: "none", cursor: "pointer", fontSize: 20, lineHeight: 1, padding: 4, borderRadius: 8, fontFamily: "inherit" },
  pinBar: { display: "flex", alignItems: "center", gap: 9, width: "100%", textAlign: "left", padding: "8px 14px", background: "#0f1620", border: "none", borderBottom: `1px solid ${LINE}`, color: TEXT, cursor: "pointer", fontFamily: "inherit" },
  pinBarLabel: { fontSize: 10, fontWeight: 700, color: ACCENT, textTransform: "uppercase", letterSpacing: 0.6 },
  pinBarText: { fontSize: 13, color: MUTED, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" },
  result: { display: "flex", flexDirection: "column", gap: 3, width: "100%", textAlign: "left", background: PANEL, border: `1px solid ${LINE}`, borderRadius: 12, padding: "10px 12px", color: TEXT, cursor: "pointer", fontFamily: "inherit" },
  resultText: { fontSize: 14, color: "#cdd9e1", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" },
  bubbleFlash: { boxShadow: `0 0 0 2px ${ACCENT}` },
  // contenteditable: it grows with its text, then scrolls past six lines.
  composerInput: {
    position: "relative",
    flex: 1,
    minWidth: 0,
    display: "block",
    background: PANEL2,
    border: `1px solid ${LINE}`,
    color: TEXT,
    borderRadius: 20,
    padding: `${COMPOSER_PAD}px 16px`,
    outline: "none",
    fontSize: 15,
    lineHeight: `${COMPOSER_LINE}px`,
    fontFamily: "inherit",
    margin: 0,
    minHeight: COMPOSER_LINE + COMPOSER_PAD * 2 + 2,
    maxHeight: COMPOSER_LINE * COMPOSER_ROWS + COMPOSER_PAD * 2 + 2,
    overflowY: "auto",
    whiteSpace: "pre-wrap",
    overflowWrap: "anywhere",
    cursor: "text",
    WebkitUserSelect: "text",
    userSelect: "text"
  },
  sendBtn: { background: ACCENT, color: "#04201d", border: "none", borderRadius: "50%", width: 40, height: 40, cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 },
  post: { background: PANEL, border: `1px solid ${LINE}`, borderRadius: 16, padding: 14 },
  postTitle: { fontFamily: "'Fraunces', serif", fontSize: 18, fontWeight: 600, margin: "4px 0 6px" },
  replyToggle: { background: "transparent", border: "none", color: ACCENT, cursor: "pointer", fontSize: 13, marginTop: 10, padding: 0 },
  replyZone: { marginTop: 10, borderTop: `1px solid ${LINE}`, paddingTop: 10, display: "flex", flexDirection: "column", gap: 8 },
  reply: { background: PANEL2, borderRadius: 10, padding: "7px 10px" },
  showEarlier: { alignSelf: "center", background: "transparent", border: `1px solid ${LINE}`, color: MUTED, borderRadius: 20, padding: "5px 14px", fontSize: 12, cursor: "pointer", fontFamily: "inherit" },
  bottomBar: { display: "flex", gap: 10, padding: 14, borderTop: `1px solid ${LINE}`, background: PANEL },
  badge: { background: ACCENT, color: "#04201d", fontWeight: 700, fontSize: 12, minWidth: 22, height: 22, padding: "0 7px", borderRadius: 11, display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 },
  poll: { display: "flex", flexDirection: "column", gap: 6, minWidth: 220 },
  pollQuestion: { display: "flex", gap: 6, alignItems: "flex-start", fontWeight: 700, fontSize: 15 },
  pollHint: { fontSize: 11, color: MUTED, marginTop: -2 },
  pollOption: { position: "relative", display: "flex", alignItems: "center", gap: 8, width: "100%", textAlign: "left", overflow: "hidden", background: "rgba(255,255,255,.06)", border: `1px solid ${LINE}`, borderRadius: 10, padding: "8px 10px", color: TEXT, cursor: "pointer", fontFamily: "inherit", fontSize: 14 },
  pollOptionMine: { borderColor: ACCENT },
  pollBar: { position: "absolute", left: 0, top: 0, bottom: 0, background: "rgba(45,212,191,.18)", transition: "width .25s ease", pointerEvents: "none" },
  pollMark: { position: "relative", width: 14, height: 14, flexShrink: 0, display: "flex" },
  pollText: { position: "relative", flex: 1, minWidth: 0 },
  pollCount: { position: "relative", fontSize: 12, color: MUTED, fontWeight: 700, flexShrink: 0 },
  pollTotal: { fontSize: 11, color: MUTED },
  msgImageBtn: { display: "block", padding: 0, margin: "2px 0 4px", border: "none", background: "transparent", cursor: "zoom-in", borderRadius: 10, overflow: "hidden", maxWidth: "100%" },
  msgImage: { display: "block", maxWidth: "100%", objectFit: "cover", background: "rgba(255,255,255,.05)", borderRadius: 10 },
  // Fixed, not absolute: it covers the whole window above every sheet.
  lightbox: { position: "fixed", inset: 0, zIndex: 100, background: "rgba(0,0,0,.92)", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", padding: 16, gap: 12, cursor: "zoom-out" },
  lightboxImg: { maxWidth: "100%", maxHeight: "calc(100% - 70px)", objectFit: "contain", borderRadius: 6 },
  lightboxClose: { position: "absolute", top: 12, right: 12, background: "rgba(255,255,255,.12)", border: "none", color: TEXT, borderRadius: "50%", width: 40, height: 40, display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer" },
  lightboxCaption: { color: TEXT, fontSize: 15, maxWidth: 480, textAlign: "center", whiteSpace: "pre-wrap", overflowWrap: "anywhere", maxHeight: 60, overflowY: "auto" },
  attachBar: { display: "flex", alignItems: "center", gap: 10, padding: "8px 12px", background: PANEL, borderTop: `1px solid ${LINE}` },
  attachThumb: { width: 48, height: 48, objectFit: "cover", borderRadius: 8, flexShrink: 0, background: PANEL2, border: `1px solid ${LINE}` },
  feedWrap: { position: "relative", flex: 1, display: "flex", flexDirection: "column", minHeight: 0 },
  scrollDown: { position: "absolute", right: 14, bottom: 14, zIndex: 35, width: 38, height: 38, borderRadius: "50%", background: PANEL, border: `1px solid ${LINE}`, color: ACCENT, cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", boxShadow: "0 6px 18px rgba(0,0,0,.45)" },
  groupCard: { display: "flex", alignItems: "center", gap: 12, background: PANEL, border: `1px solid ${LINE}`, borderRadius: 14, padding: 12, cursor: "pointer", color: TEXT },
  groupAvatar: { width: 40, height: 40, borderRadius: 12, background: "linear-gradient(135deg,#2dd4bf,#0e7490)", display: "flex", alignItems: "center", justifyContent: "center", fontWeight: 700, color: "#04201d", flexShrink: 0 },
  empty: { textAlign: "center", padding: "40px 20px", color: MUTED, display: "flex", flexDirection: "column", alignItems: "center", gap: 8 },
  muted: { color: MUTED, fontSize: 13 },
  nameBtn: { background: "transparent", border: "none", color: MUTED, fontSize: 13, cursor: "pointer", padding: 0, textAlign: "left" },
  warn: { background: "#3a2a08", border: "1px solid #7c5e16", color: "#fcd34d", borderRadius: 12, padding: "10px 12px", fontSize: 13, marginBottom: 14, lineHeight: 1.4 },
  keyBox: { display: "flex", alignItems: "center", gap: 8, background: PANEL2, border: `1px solid ${ACCENT}`, borderRadius: 12, padding: "12px 14px", marginTop: 6 },
  modalWrap: { position: "absolute", inset: 0, background: "rgba(0,0,0,.6)", display: "flex", alignItems: "flex-end", justifyContent: "center", zIndex: 50 },
  modal: { background: PANEL, borderTop: `1px solid ${LINE}`, borderRadius: "20px 20px 0 0", padding: 20, width: "100%", maxWidth: 480, maxHeight: "85%", overflowY: "auto", boxSizing: "border-box" },
  modalHead: { display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 14 },
  linkBox: { display: "flex", alignItems: "center", gap: 8, background: PANEL2, border: `1px solid ${LINE}`, borderRadius: 12, padding: "10px 12px", marginTop: 6 },
  memberRow: { display: "flex", alignItems: "center", gap: 10, background: PANEL2, borderRadius: 12, padding: 10 },
  miniBtn: { background: "transparent", border: `1px solid ${LINE}`, borderRadius: 8, padding: 7, cursor: "pointer", display: "flex" },
  error: { color: "#f87171", fontSize: 13, marginTop: 8 },
  settingsGroup: { display: "flex", flexDirection: "column", gap: 8, marginBottom: 16 },
  settingsRow: { display: "flex", alignItems: "center", gap: 10, width: "100%", background: PANEL2, border: `1px solid ${LINE}`, borderRadius: 12, padding: "12px 14px", color: TEXT, cursor: "pointer", fontSize: 15, fontWeight: 600, fontFamily: "inherit", textAlign: "left" },
  settingsLogout: { marginTop: 16, color: "#f87171", background: "#2a1518", borderColor: "#5b2730" },
  dangerZone: { marginTop: 18, paddingTop: 14, borderTop: `1px solid #3a1f24` },
  dangerBtn: { width: "100%", background: "#2a1518", color: "#f87171", border: "1px solid #5b2730", borderRadius: 12, padding: "12px", fontWeight: 700, cursor: "pointer", display: "flex", gap: 8, alignItems: "center", justifyContent: "center" }
};
const CSS = `
@import url('https://fonts.googleapis.com/css2?family=Fraunces:opsz,wght@9..144,500;9..144,600&family=Outfit:wght@400;500;600;700&display=swap');
* { box-sizing: border-box; }
::-webkit-scrollbar { width: 0; }
.reveal { animation: rise .25s ease both; }
@keyframes rise { from { opacity:0; transform: translateY(6px);} to {opacity:1; transform:none;} }
.sheet { animation: slideUp .25s cubic-bezier(.2,.8,.2,1) both; }
@keyframes slideUp { from { transform: translateY(100%);} to { transform: none;} }
.pulse { animation: p 1.2s ease-in-out infinite; color:${ACCENT}; }
@keyframes p { 0%,100%{opacity:.3;} 50%{opacity:1;} }
input::placeholder, textarea::placeholder { color:#54636e; }
[data-role="composer-input"][data-empty="1"]::before { content: attr(data-placeholder); position: absolute; left: 16px; right: 16px; top: ${COMPOSER_PAD}px; color: #54636e; pointer-events: none; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
`;
window.CommunityChat = CommunityChat;
