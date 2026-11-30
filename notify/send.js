// Sends daily reminders and family updates as web push notifications.
// Runs on a GitHub Actions schedule. Needs one secret: FIREBASE_SA (service account JSON).
const admin = require("firebase-admin");
const webpush = require("web-push");

if (!process.env.FIREBASE_SA) { console.log("FIREBASE_SA secret not set yet; nothing to do."); process.exit(0); }
admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SA)) });
const db = admin.firestore();
const TS = admin.firestore.Timestamp;
const START = Date.UTC(2026, 11, 1); // Dec 1, 2026

const first = n => String(n || "Someone").trim().split(/\s+/)[0];
const list = a => a.length <= 2 ? a.join(" and ") : `${a.slice(0, -1).join(", ")} and ${a[a.length - 1]}`;
function localParts(tz, d = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(d).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, mins: (+p.hour) * 60 + (+p.minute), y: +p.year, m: +p.month, d: +p.day };
}

(async () => {
  // VAPID keys live in Firestore so only one secret is needed. meta/vapid is unreadable by clients.
  const vref = db.doc("meta/vapid");
  let v = (await vref.get()).data();
  if (!v || !v.privateKey) { v = webpush.generateVAPIDKeys(); await vref.set(v); console.log("Created VAPID keys"); }
  await db.doc("meta/public").set({ vapid: v.publicKey }, { merge: true });
  webpush.setVapidDetails("https://icy-azul.github.io/nt30/", v.publicKey, v.privateKey);

  const metaRef = db.doc("meta/notify");
  const meta = (await metaRef.get()).data() || {};
  const now = new Date();
  const since = meta.last ? meta.last.toDate() : new Date(now - 20 * 60e3);

  const subs = (await db.collection("push").get()).docs.map(d => ({ id: d.id, ...d.data() })).filter(s => s.sub && s.sub.endpoint);
  console.log(`${subs.length} subscribers`);
  if (!subs.length) { await metaRef.set({ last: TS.fromDate(now) }); return; }
  const members = new Map((await db.collection("members").get()).docs.map(d => [d.id, d.data()]));

  const send = async (s, payload) => {
    try { await webpush.sendNotification(s.sub, JSON.stringify(payload), { TTL: 6 * 3600, urgency: "normal" }); return true; }
    catch (e) {
      if (e.statusCode === 404 || e.statusCode === 410) { await db.doc(`push/${s.id}`).update({ sub: null }); console.log("removed expired sub", s.id); }
      else console.log("push error", s.id, e.statusCode, e.body);
      return false;
    }
  };

  // 1) family updates since the last run
  const ev = (await db.collection("feed").where("at", ">", TS.fromDate(since)).where("at", "<=", TS.fromDate(now)).get()).docs.map(d => d.data());
  let sentFam = 0;
  if (ev.length) for (const s of subs) {
    if (s.others === false) continue;
    const others = ev.filter(e => e.uid !== s.id);
    const fin = [...new Set(others.filter(e => e.type === "finish").map(e => first(e.name)))];
    const done = [...new Set(others.filter(e => e.type === "done").map(e => first(e.name)))].filter(n => !fin.includes(n));
    const th = [...new Set(others.filter(e => e.type === "thought").map(e => first(e.name)))];
    const parts = [];
    if (fin.length) parts.push(`${list(fin)} finished the whole challenge! 🎉`);
    if (done.length) parts.push(`${list(done)} reached ${done.length === 1 ? "a milestone" : "milestones"}.`);
    if (th.length) parts.push(`${list(th)} shared ${th.length === 1 ? "a thought" : "thoughts"}.`);
    if (!parts.length) continue;
    if (await send(s, { title: "New Testament in 30 Days", body: parts.join(" "), tag: "family", url: "./#feed" })) sentFam++;
  }

  // 1b) likes and comments on your posts, bundled per person
  let sentSoc = 0;
  try {
    const subBy = new Map(subs.map(s => [s.id, s]));
    const what = e => e.type === "hl" ? "highlight" : e.type === "thought" ? "thought" : e.type === "finish" ? "finish" : "finished reading";
    const tsMs = t => t && t.toMillis ? t.toMillis() : 0;
    const out = new Map(); // uid -> { likes: Map(postId -> {e, names}), comments: [] }
    const box = u => { if (!out.has(u)) out.set(u, { likes: new Map(), comments: [] }); return out.get(u); };
    const sinceMs = since.getTime(), nowMs = now.getTime();
    const liked = (await db.collection("feed").where("lh", ">", TS.fromDate(since)).get()).docs.map(d => ({ id: d.id, ...d.data() }));
    for (const e of liked) {
      const hn = e.hn || {};
      const names = Object.entries(hn).filter(([u, v]) => u !== e.uid && (e.hearts || []).includes(u) && tsMs(v && v.t) > sinceMs && tsMs(v && v.t) <= nowMs).map(([, v]) => first(v.n));
      if (names.length) box(e.uid).likes.set(e.id, { e, names });
    }
    const talked = (await db.collection("feed").where("lc", ">", TS.fromDate(since)).get()).docs.map(d => ({ id: d.id, ref: d.ref, ...d.data() }));
    for (const e of talked) {
      const all = (await e.ref.collection("comments").orderBy("at", "asc").get()).docs.map(d => d.data());
      const fresh = all.filter(c => tsMs(c.at) > sinceMs && tsMs(c.at) <= nowMs);
      for (const c of fresh) {
        const who = c.au ? "The author" : first(c.name);
        const earlier = all.filter(x => tsMs(x.at) < tsMs(c.at)).map(x => x.uid);
        const to = new Set([e.uid, ...earlier]); to.delete(c.uid);
        for (const u of to) {
          const owner = u === e.uid, postBy = e.anon ? "an anonymous post" : `${first(e.name)}'s ${what(e)}`;
          box(u).comments.push(`${who} ${owner ? `commented on your ${what(e)}` : `also commented on ${postBy}`}: "${String(c.text || "").slice(0, 80)}${String(c.text || "").length > 80 ? "…" : ""}"`);
        }
      }
    }
    for (const [u, b] of out) {
      const s = subBy.get(u); if (!s || s.social === false) continue;
      const lines = [];
      for (const { e, names } of b.likes.values()) lines.push(`${list([...new Set(names)])} liked your ${what(e)}.`);
      lines.push(...b.comments);
      if (!lines.length) continue;
      const body = lines.length > 3 ? `${lines.slice(0, 3).join(" ")} +${lines.length - 3} more` : lines.join(" ");
      if (await send(s, { title: b.comments.length ? "New comments" : "New likes", body, tag: "social", url: "./#feed" })) sentSoc++;
    }
  } catch (e) { console.log("social notifications skipped:", e.message); }
  console.log(`social pushes ${sentSoc}`);

  // 2) daily reminders at each person's chosen local time
  let sentRem = 0;
  for (const s of subs) {
    if (s.remind === false) continue;
    const tz = s.tz || "America/Denver";
    let lp; try { lp = localParts(tz, now); } catch (e) { lp = localParts("America/Denver", now); }
    if (s.lastRemind === lp.date) continue;
    const [hh, mm] = String(s.time || "19:00").split(":").map(Number);
    const target = hh * 60 + (mm || 0);
    if (lp.mins < target || lp.mins > target + 50) continue; // GitHub schedules can run late
    const m = members.get(s.id) || {};
    const off = Number.isInteger(m.off) ? m.off : (s.off || 0);
    const idx = Math.round((Date.UTC(lp.y, lp.m - 1, lp.d) - START) / 864e5) - off;
    if (idx > 29) continue;
    const d = Array.isArray(m.d) ? m.d : [];
    if (d.length >= 30 || (idx < 0 && !d.length)) continue;
    // your own pace: remind only if you haven't finished a milestone today
    const t = m.t || {};
    const readToday = d.some(i => { const v = t[i]; if (!v) return false; try { return localParts(tz, new Date(v)).date === lp.date; } catch (e) { return false; } });
    await db.doc(`push/${s.id}`).update({ lastRemind: lp.date });
    if (readToday) continue;
    let next = 0; while (d.includes(next)) next++;
    const due = Math.min(idx + 1, 30), behind = idx > 0 ? Array.from({ length: Math.min(idx, 30) }, (_, i) => i).filter(i => !d.includes(i)).length : 0, ahead = d.length - Math.max(due, 0);
    const body = idx < 0 ? `Milestone ${next + 1} is ready when you are. The challenge starts Dec 1!`
      : behind ? `Milestone ${next + 1} is ready, plus ${behind} to catch up. You've got this!`
      : ahead > 0 ? `Milestone ${next + 1} is ready. You're ${ahead} ahead!`
      : `Milestone ${next + 1} is ready. A few chapters and you're done for today!`;
    if (await send(s, { title: `Time for today's reading, ${first(m.name || s.name)}`, body, tag: "remind", url: "./" })) sentRem++;
  }

  await metaRef.set({ last: TS.fromDate(now) });
  console.log(`events ${ev.length}, family pushes ${sentFam}, reminders ${sentRem}`);
})().catch(e => { console.error(e); process.exit(1); });
