// Phone control through one shared Telegram bot. A Mac with lifetime access registers here and gets a short code;
// sending that code to the bot links the Telegram chat to the Mac. Messages to the bot are then kept in the Mac's
// inbox and the Mac is told to fetch them through a contentless ping on its secret ntfy.sh topic, so it needs no
// polling. The Mac answers through /send, which posts to the linked chats.
//
//   POST /api/phone/register  {device, secret, name}       -> {topic, bot, chats}   (first call sets the secret)
//   POST /api/phone/code      (device auth)                 -> {code, expiresIn}     a new code, the old one stops working
//   GET  /api/phone/inbox     (device auth)                 -> {items}               and removes them
//   POST /api/phone/send      (device auth) {chat?, text, buttons?, edit?} -> {messages: [{chat, id}]}
//                             or {chat?, photo (base64 JPEG), caption?}  a screenshot
//   POST /api/phone/unlink    (device auth) {chat?}         -> {chats}               all chats when none is given
//   POST /api/phone/telegram  Telegram webhook (X-Telegram-Bot-Api-Secret-Token)
//
// Device auth: header "authorization: Device <device>:<secret>".
// Env vars (Netlify): TELEGRAM_BOT_TOKEN, TELEGRAM_BOT_USERNAME, TELEGRAM_WEBHOOK_SECRET,
// PHONE_DEV_DEVICES (optional, comma-separated device ids allowed without a purchase: developer builds),
// TELEGRAM_API (optional, a fake Telegram for local testing).
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { getStore } from "@netlify/blobs";

const json = (body, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
const store = () => getStore({ name: "phone", consistency: "strong" });
const licenses = () => getStore({ name: "licenses", consistency: "strong" });
const validDevice = (d) => typeof d === "string" && /^[A-Za-z0-9-]{16,64}$/.test(d);
const sha = (s) => createHash("sha256").update(String(s)).digest("hex");
const safeEqual = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
};

const CODE_TTL = 10 * 60 * 1000;
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O, 1/I
const newCode = () => [...randomBytes(8)].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join("");
const normalizeCode = (s) => String(s || "").toUpperCase().replace(/[^A-Z0-9]/g, "");

async function paid(device) {
  const dev = (process.env.PHONE_DEV_DEVICES || "").split(",").map((s) => s.trim()).filter(Boolean);
  return dev.includes(device) || !!(await licenses().get(`dev:${device}`));
}

async function telegram(method, body) {
  const api = process.env.TELEGRAM_API || "https://api.telegram.org"; // overridable for local testing
  const form = body instanceof FormData;
  const res = await fetch(`${api}/bot${process.env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: form ? {} : { "content-type": "application/json" },
    body: form ? body : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!data.ok) throw new Error(`Telegram ${method}: ${data.description || res.status}`);
  return data.result;
}

/** Tells the Mac there's something in its inbox. Carries nothing, so the public topic leaks nothing. */
const ring = (topic) => fetch(`https://ntfy.sh/${topic}`, { method: "POST", body: "1" }).catch(() => {});

async function deviceFromAuth(req) {
  const m = /^Device ([A-Za-z0-9-]+):(\S+)$/.exec(req.headers.get("authorization") || "");
  if (!m || !validDevice(m[1])) return null;
  const rec = await store().get(`device:${m[1]}`, { type: "json" });
  if (!rec || !safeEqual(rec.secretHash, sha(m[2]))) return null;
  return { id: m[1], ...rec };
}

async function enqueue(device, item) {
  const key = `inbox:${device.id}/${Date.now().toString().padStart(15, "0")}-${randomBytes(3).toString("hex")}`;
  await store().setJSON(key, { ...item, at: Date.now() });
  await ring(device.topic);
}

// MARK: Mac endpoints

async function register(req) {
  const { device, secret, name } = await req.json().catch(() => ({}));
  if (!validDevice(device) || typeof secret !== "string" || secret.length < 32) return json({ error: "Bad request." }, 400);
  if (!(await paid(device))) return json({ error: "Phone control comes with lifetime access." }, 402);
  const s = store();
  let rec = await s.get(`device:${device}`, { type: "json" });
  if (rec && !safeEqual(rec.secretHash, sha(secret))) return json({ error: "This Mac is registered with another key." }, 403);
  const label = String(name || "Mac").slice(0, 60);
  // Written only when something changed, so a reconnecting Mac can't undo a chat being linked at that moment.
  if (!rec || rec.name !== label) {
    rec = rec || { secretHash: sha(secret), topic: `opthelper-${randomBytes(18).toString("hex")}`, chats: [], createdAt: new Date().toISOString() };
    rec.name = label;
    await s.setJSON(`device:${device}`, rec);
  }
  return json({ topic: rec.topic, bot: process.env.TELEGRAM_BOT_USERNAME || "", chats: rec.chats });
}

async function code(device) {
  const s = store();
  if (device.code) await s.delete(`code:${device.code}`);
  const c = newCode();
  await s.setJSON(`code:${c}`, { device: device.id, expires: Date.now() + CODE_TTL });
  const { id, ...rec } = device;
  await s.setJSON(`device:${id}`, { ...rec, code: c });
  return json({ code: c, expiresIn: CODE_TTL / 1000 });
}

async function inbox(device) {
  const s = store();
  const { blobs } = await s.list({ prefix: `inbox:${device.id}/` });
  blobs.sort((a, b) => a.key.localeCompare(b.key));
  const items = [];
  for (const b of blobs) {
    const item = await s.get(b.key, { type: "json" });
    if (item) items.push(item);
    await s.delete(b.key);
  }
  return json({ items });
}

async function send(req, device) {
  const { chat, text, buttons, edit, photo, caption } = await req.json().catch(() => ({}));
  const chats = chat == null ? device.chats.map((c) => c.id) : device.chats.some((c) => c.id === chat) ? [chat] : [];
  if (typeof photo === "string") {
    if (!chats.length) return json({ error: "No linked chat." }, 404);
    return sendPhoto(chats, Buffer.from(photo, "base64"), caption);
  }
  if (typeof text !== "string" || !text.trim()) return json({ error: "Bad request." }, 400);
  if (!chats.length) return json({ error: "No linked chat." }, 404);
  const body = { text: text.length > 4000 ? text.slice(0, 4000) + "…" : text, disable_web_page_preview: true };
  if (Array.isArray(buttons)) {
    body.reply_markup = {
      inline_keyboard: buttons.map((row) => row.map((b) => ({ text: String(b.text).slice(0, 60), callback_data: String(b.data).slice(0, 64) }))),
    };
  }
  const messages = [];
  for (const c of chats) {
    try {
      const r = edit ? await telegram("editMessageText", { ...body, chat_id: c, message_id: edit })
                     : await telegram("sendMessage", { ...body, chat_id: c });
      messages.push({ chat: c, id: r.message_id ?? edit });
    } catch (err) {
      // An edit with unchanged text is refused; that isn't worth failing over.
      if (!String(err.message).includes("not modified")) console.error("phone send:", err.message);
    }
  }
  return json({ messages });
}

async function sendPhoto(chats, jpeg, caption) {
  // JPEG files start FF D8 FF; Telegram takes photos up to 10 MB.
  if (jpeg.length < 3 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8 || jpeg.length > 10 * 1024 * 1024) return json({ error: "Bad photo." }, 400);
  const messages = [];
  for (const c of chats) {
    const form = new FormData();
    form.append("chat_id", String(c));
    if (typeof caption === "string" && caption.trim()) form.append("caption", caption.slice(0, 1000));
    form.append("photo", new Blob([jpeg], { type: "image/jpeg" }), "screenshot.jpg");
    try {
      const r = await telegram("sendPhoto", form);
      messages.push({ chat: c, id: r.message_id });
    } catch (err) {
      console.error("phone photo:", err.message);
    }
  }
  return messages.length ? json({ messages }) : json({ error: "Telegram didn't take the photo." }, 502);
}

async function unlink(req, device) {
  const { chat } = await req.json().catch(() => ({}));
  const s = store();
  const gone = device.chats.filter((c) => chat == null || c.id === chat);
  for (const c of gone) {
    await s.delete(`chat:${c.id}`);
    await telegram("sendMessage", { chat_id: c.id, text: `Unlinked from ${device.name}. Send a new code from OptHelper to link again.` }).catch(() => {});
  }
  const { id, ...rec } = device;
  rec.chats = device.chats.filter((c) => !gone.includes(c));
  await s.setJSON(`device:${id}`, rec);
  return json({ chats: rec.chats });
}

// MARK: Telegram

const HELP =
  "I pass your messages to OptHelper on your Mac.\n\n" +
  "To link: on your Mac open OptHelper › Preferences › Phone, press Link a phone, and send me the code it shows.\n\n" +
  "Once linked, ask anything, or use a command:\n" +
  "/open <what> opens apps, sites, files or runs shortcuts\n" +
  "/search <what> searches the web on your Mac\n" +
  "/execute <task> plans a task for you to approve, then does it\n" +
  "/snapshot sends a screenshot of your Mac's screen\n" +
  "/unlink stops this chat controlling your Mac";

// The bot's command menu. Bump the version to have the next webhook call update it in Telegram.
const COMMANDS_VERSION = 2;
const COMMANDS = [
  { command: "open", description: "Open apps, sites or files on your Mac" },
  { command: "search", description: "Search the web on your Mac" },
  { command: "execute", description: "Plan a task to approve, then run it" },
  { command: "snapshot", description: "Screenshot of your Mac's screen" },
  { command: "help", description: "How to link your Mac and what to send" },
  { command: "unlink", description: "Stop this chat controlling your Mac" },
];

async function ensureCommands() {
  const s = store();
  if ((await s.get("meta:commands")) === String(COMMANDS_VERSION)) return;
  await telegram("setMyCommands", { commands: COMMANDS });
  await s.set("meta:commands", String(COMMANDS_VERSION));
}

async function linkChat(chatId, from, raw) {
  const s = store();
  const c = normalizeCode(raw);
  const entry = c.length === 8 ? await s.get(`code:${c}`, { type: "json" }) : null;
  if (!entry || entry.expires < Date.now()) return false;
  const rec = await s.get(`device:${entry.device}`, { type: "json" });
  if (!rec || !(await paid(entry.device))) return false;
  await s.delete(`code:${c}`);
  const old = await s.get(`chat:${chatId}`, { type: "json" });
  if (old && old.device !== entry.device) {
    const prev = await s.get(`device:${old.device}`, { type: "json" });
    if (prev) await s.setJSON(`device:${old.device}`, { ...prev, chats: prev.chats.filter((x) => x.id !== chatId) });
  }
  const name = [from?.first_name, from?.last_name].filter(Boolean).join(" ") || from?.username || "Telegram";
  rec.chats = [...rec.chats.filter((x) => x.id !== chatId), { id: chatId, name, username: from?.username || "" }];
  delete rec.code;
  await s.setJSON(`device:${entry.device}`, rec);
  await s.setJSON(`chat:${chatId}`, { device: entry.device });
  await enqueue({ id: entry.device, ...rec }, { type: "linked", chat: chatId, name });
  await telegram("sendMessage", {
    chat_id: chatId,
    text: `Linked to ${rec.name}. Ask anything, or use /open, /search, /execute or /snapshot. OptHelper has to be running on the Mac.`,
  });
  return true;
}

async function onMessage(msg) {
  if (msg.chat?.type !== "private" || typeof msg.text !== "string") return;
  const chatId = msg.chat.id, text = msg.text.trim();
  const s = store();
  const link = await s.get(`chat:${chatId}`, { type: "json" });
  const device = link ? await s.get(`device:${link.device}`, { type: "json" }) : null;

  if (/^\/start\b/.test(text)) {
    const payload = text.replace(/^\/start\s*/, "");
    if (payload && (await linkChat(chatId, msg.from, payload))) return;
    return telegram("sendMessage", { chat_id: chatId, text: device ? `This chat is linked to ${device.name}.\n\n${HELP}` : `Hi! ${HELP}` });
  }
  if (/^\/help\b/.test(text)) return telegram("sendMessage", { chat_id: chatId, text: HELP });
  if (/^\/unlink\b/.test(text)) {
    if (!device) return telegram("sendMessage", { chat_id: chatId, text: "This chat isn't linked to a Mac." });
    await s.delete(`chat:${chatId}`);
    await s.setJSON(`device:${link.device}`, { ...device, chats: device.chats.filter((c) => c.id !== chatId) });
    await enqueue({ id: link.device, ...device }, { type: "unlinked", chat: chatId });
    return telegram("sendMessage", { chat_id: chatId, text: `Unlinked from ${device.name}.` });
  }
  if (!device) {
    if (await linkChat(chatId, msg.from, text)) return;
    return telegram("sendMessage", { chat_id: chatId, text: `That isn't a valid code, or it has expired.\n\n${HELP}` });
  }
  if (!(await paid(link.device))) {
    return telegram("sendMessage", { chat_id: chatId, text: "Phone control comes with OptHelper's lifetime access." });
  }
  // "/open github" (or "/open@bot github") is the same as "@open github" in the launcher.
  const cmd = /^\/([a-z]+)(?:@\w+)?(?:\s+([\s\S]*))?$/i.exec(text);
  let item = { type: "message", chat: chatId, text, messageId: msg.message_id };
  if (cmd) {
    const name = cmd[1].toLowerCase(), rest = (cmd[2] || "").trim();
    if (name === "snapshot" || name === "screenshot") item = { type: "snapshot", chat: chatId };
    else if (["open", "search", "execute"].includes(name)) {
      if (!rest) return telegram("sendMessage", { chat_id: chatId, text: `Write what you want after it, e.g. "/${name} ${{ open: "github", search: "weather in Pune", execute: "send Sam the latest report on Slack" }[name]}".` });
      item.text = `@${name} ${rest}`;
    } else return telegram("sendMessage", { chat_id: chatId, text: `I don't know /${name}.\n\n${HELP}` });
  }
  await enqueue({ id: link.device, ...device }, item);
  await telegram("sendChatAction", { chat_id: chatId, action: item.type === "snapshot" ? "upload_photo" : "typing" }).catch(() => {});
}

async function onButton(q) {
  const chatId = q.message?.chat?.id;
  const link = chatId != null ? await store().get(`chat:${chatId}`, { type: "json" }) : null;
  const device = link ? await store().get(`device:${link.device}`, { type: "json" }) : null;
  if (!device) return telegram("answerCallbackQuery", { callback_query_id: q.id, text: "This chat isn't linked to a Mac." });
  await enqueue({ id: link.device, ...device }, { type: "button", chat: chatId, data: q.data, messageId: q.message.message_id });
  await telegram("answerCallbackQuery", { callback_query_id: q.id });
}

async function webhook(req) {
  const secret = process.env.TELEGRAM_WEBHOOK_SECRET;
  if (!secret || !safeEqual(req.headers.get("x-telegram-bot-api-secret-token") || "", secret)) return json({ error: "Forbidden." }, 403);
  const update = await req.json().catch(() => ({}));
  await ensureCommands().catch((err) => console.error("phone commands:", err.message));
  try {
    if (update.message) await onMessage(update.message);
    else if (update.callback_query) await onButton(update.callback_query);
  } catch (err) {
    console.error("phone webhook:", err);
  }
  return json({ ok: true }); // always 200, or Telegram keeps retrying the same update
}

export default async (req) => {
  const route = new URL(req.url).pathname.replace(/^\/api\/phone\/?/, "");
  try {
    if (route === "telegram" && req.method === "POST") return await webhook(req);
    if (route === "register" && req.method === "POST") return await register(req);
    const device = await deviceFromAuth(req);
    if (!device) return json({ error: "Unauthorized." }, 401);
    if (route === "inbox" && req.method === "GET") return await inbox(device);
    if (req.method !== "POST") return json({ error: "Method not allowed." }, 405);
    if (!(await paid(device.id))) return json({ error: "Phone control comes with lifetime access." }, 402);
    if (route === "code") return await code(device);
    if (route === "send") return await send(req, device);
    if (route === "unlink") return await unlink(req, device);
    return json({ error: "Not found." }, 404);
  } catch (err) {
    console.error("phone:", route, err);
    return json({ error: "Something went wrong. Try again in a minute." }, 502);
  }
};

export const config = { path: "/api/phone/*" };
