// Telegram bot - no libraries needed (Node 18+).
// Set BOT_TOKEN (from @BotFather) in your host's environment variables.

const TOKEN = process.env.BOT_TOKEN;
const API = (process.env.TELEGRAM_API || 'https://api.telegram.org') + '/bot' + TOKEN;

// ---------- COMMANDS (platform independent: reuse these for WhatsApp later) ----------
const jokes = [
  'Why do programmers prefer dark mode? Because light attracts bugs.',
  'I told my phone I needed space. Now it says "Storage almost full".',
  'There are 10 kinds of people: those who understand binary and those who do not.',
];
const pick = (a) => a[Math.floor(Math.random() * a.length)];

const commands = {
  start: () => 'Hello! I am your tool bot. Send /help to see what I can do.',
  help: () => 'Commands:\n/ping - check I am alive\n/time - current time\n/id - your chat id\n/echo <text>\n/dice - roll a dice\n/flip - flip a coin\n/joke - random joke\n/calc <math> - e.g. /calc 12*(3+4)',
  ping: () => 'pong',
  time: () => new Date().toUTCString(),
  id: (ctx) => 'Your chat id: ' + ctx.chatId,
  echo: (ctx) => ctx.args || 'Usage: /echo hello',
  dice: () => 'You rolled: ' + (1 + Math.floor(Math.random() * 6)),
  flip: () => pick(['Heads', 'Tails']),
  joke: () => pick(jokes),
  calc: (ctx) => {
    const e = ctx.args;
    if (!e) return 'Usage: /calc 2+2';
    if (!/^[0-9+\-*/%.() ]+$/.test(e) || e.length > 80) return 'Only numbers and + - * / % ( ) are allowed.';
    try {
      const r = Function('"use strict"; return (' + e + ')')();
      return Number.isFinite(r) ? e + ' = ' + r : 'Cannot calculate that.';
    } catch (_) { return 'Invalid expression.'; }
  },
};

function handleText(text, chatId) {
  const m = /^\/(\w+)(?:@\w+)?\s*([\s\S]*)$/.exec((text || '').trim());
  if (!m) return 'Send /help to see my commands.';
  const fn = commands[m[1].toLowerCase()];
  return fn ? fn({ chatId, args: m[2].trim() }) : 'Unknown command. Send /help.';
}

// ---------- TELEGRAM CONNECTION ----------
const call = (method, body) =>
  fetch(API + '/' + method, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) }).then((r) => r.json());

async function main() {
  const me = await call('getMe');
  if (!me.ok) { console.log('Telegram rejected the token:', me.description); process.exit(1); }
  console.log('Bot @' + me.result.username + ' is online');
  let offset = 0;
  for (;;) {
    try {
      const r = await call('getUpdates', { offset, timeout: 30 });
      if (!r.ok) throw new Error(r.description);
      for (const u of r.result) {
        offset = u.update_id + 1;
        const msg = u.message;
        if (!msg || !msg.text) continue;
        console.log('msg from', msg.chat.id + ':', msg.text.slice(0, 60));
        await call('sendMessage', { chat_id: msg.chat.id, text: handleText(msg.text, msg.chat.id) });
      }
    } catch (e) {
      console.log('error:', e.message);
      await new Promise((s) => setTimeout(s, 5000));
    }
  }
}

if (!TOKEN) {
  console.log('BOT_TOKEN is missing. Add it in your environment variables.');
  process.exit(1);
}

// Tiny web server so hosts that need an open port (Render web service) stay happy
if (process.env.PORT) {
  require('http').createServer((q, s) => s.end('bot is running')).listen(process.env.PORT, '0.0.0.0');
}
main();
