import 'dotenv/config';
import makeWASocket, { DisconnectReason, useMultiFileAuthState } from '@whiskeysockets/baileys';
import { Bot } from 'grammy';
import pino from 'pino';
import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';

// ==========================================
// CONFIGURATION
// ==========================================
const TOKEN = process.env.BOT_TOKEN;
const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = process.env.DATA_DIR || './sessions';

if (!TOKEN) throw new Error('BOT_TOKEN is missing from environment variables.');

const bot = new Bot(TOKEN);
const logger = pino({ level: 'silent' });
const SESSION_DIR = path.resolve(DATA_DIR);

await fs.mkdir(SESSION_DIR, { recursive: true });

const sessions = new Map();
const locks = new Set();
const reconnectTimers = new Map();
const groupSettings = new Map(); // antilink, antispam, rules

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const getPath = id => path.join(SESSION_DIR, String(id));
const getRecord = id => sessions.get(String(id));
const getCode = error => error?.output?.statusCode ?? error?.statusCode ?? null;
const isPrivate = ctx => ctx.chat?.type === 'private';
const cleanJid = jid => (jid || '').split(':')[0];

async function sendTelegram(id, message) {
  try { await bot.api.sendMessage(Number(id), message); return true; } 
  catch (error) { return false; }
}

// ==========================================
// MENU
// ==========================================
function getMenu() {
  return [
    '🚀 MY WA HOST V3',
    '',
    'TELEGRAM COMMANDS',
    '/pair NUMBER - Pair WhatsApp',
    '/status - Connection status',
    '/logout - Disconnect WhatsApp',
    '/send NUMBER | MSG - Send message',
    '/menu - This menu',
    '',
    'WHATSAPP COMMANDS (Prefix: .)',
    '--- GENERAL ---',
    '.menu .help .ping .alive .status .time .jid .profile .info',
    '.groups .contacts .math [expr] .echo [text] .quote [text]',
    '.reverse [text] .upper [text] .lower [text] .count [text]',
    '.dice .flip .8ball [q] .joke .fact .truth .dare .riddle',
    '.compliment .insult .choose a|b .rate [text] .slap @user',
    '.hug @user .wave .cry .laugh .dance .run .jump',
    '',
    '--- GROUP ADMIN ---',
    '.add [num] .kick @user .promote @user .demote @user',
    '.mute .unmute .group open .group close .link .revoke',
    '.tagall .hidetag .subject [text] .desc [text]',
    '.groupinfo .gstatus .members .admins .rules .setrules [text]',
    '.warn @user .warnings @user .resetwarn @user',
    '.antilink on/off .antispam on/off .delete (reply)'
  ].join('\n');
}

// ==========================================
// SAFE MATH PARSER
// ==========================================
function calculateMath(expression) {
  if (!expression || expression.length > 100) throw new Error('Invalid expression');
  if (!/^[\d+\-*/().%\s]+$/.test(expression)) throw new Error('Only basic arithmetic supported.');
  const tokens = expression.match(/\d+(?:\.\d+)?|[()+\-*/%]/g) || [];
  if (tokens.join('') !== expression.replace(/\s/g, '')) throw new Error('Invalid expression');
  let index = 0;
  function primary() {
    const token = tokens[index++];
    if (token === '(') { const value = sum(); if (tokens[index++] !== ')') throw new Error('Missing bracket'); return value; }
    if (token === '-') return -primary();
    if (token === '+') return primary();
    const number = Number(token);
    if (!Number.isFinite(number)) throw new Error('Invalid number');
    return number;
  }
  function product() {
    let value = primary();
    while (['*', '/', '%'].includes(tokens[index])) {
      const operator = tokens[index++]; const next = primary();
      if ((operator === '/' || operator === '%') && next === 0) throw new Error('Division by zero');
      if (operator === '*') value *= next;
      if (operator === '/') value /= next;
      if (operator === '%') value %= next;
    }
    return value;
  }
  function sum() {
    let value = product();
    while (['+', '-'].includes(tokens[index])) {
      const operator = tokens[index++]; const next = product();
      value = operator === '+' ? value + next : value - next;
    }
    return value;
  }
  const result = sum();
  if (index !== tokens.length || !Number.isFinite(result)) throw new Error('Invalid expression');
  return result;
}

// ==========================================
// WHATSAPP CONNECTION
// ==========================================
async function connectWhatsApp(userId, phoneNumber = null, reconnectCount = 0) {
  userId = String(userId);
  const authPath = getPath(userId);
  await fs.mkdir(authPath, { recursive: true });

  const { state, saveCreds } = await useMultiFileAuthState(authPath);
  const sock = makeWASocket({
    auth: state, logger,
    markOnlineOnConnect: false, syncFullHistory: false,
    connectTimeoutMs: 60000, defaultQueryTimeoutMs: 60000, keepAliveIntervalMs: 25000
  });

  const record = {
    sock, state, phoneNumber, connected: false, stopped: false,
    connectionState: 'connecting', pairingRequested: false,
    pairingCode: null, pairingTimer: null, reconnecting: false, reconnectCount
  };

  sessions.set(userId, record);
  console.log(`[WA] Socket started for ${userId}`);

  sock.ev.on('creds.update', async () => { try { await saveCreds(); } catch (error) {} });

  async function requestPairingCode() {
    if (!phoneNumber || state.creds.registered || record.stopped || record.pairingRequested) return;
    if (sessions.get(userId) !== record) return;
    record.pairingRequested = true;
    try {
      console.log(`[PAIR] Requesting code for ${userId}`);
      const code = await sock.requestPairingCode(phoneNumber);
      if (record.stopped || sessions.get(userId) !== record) return;
      record.pairingCode = code;
      await sendTelegram(userId, `🔐 PAIRING CODE: ${code}\n\n1. Open WhatsApp.\n2. Linked Devices.\n3. Link with phone number.\n4. Enter code.`);
    } catch (error) {
      record.pairingRequested = false; record.pairingCode = null;
      await sendTelegram(userId, `❌ Pairing failed: ${error.message}`);
    }
  }

  sock.ev.on('connection.update', async update => {
    if (sessions.get(userId) !== record) return;
    const { connection, lastDisconnect } = update;

    if (connection === 'connecting') { record.connectionState = 'connecting'; }
    if (connection === 'open') {
      record.connectionState = 'open'; record.connected = true;
      record.reconnecting = false; record.reconnectCount = 0;
      if (record.pairingTimer) { clearTimeout(record.pairingTimer); record.pairingTimer = null; }
      console.log(`[WA] Connected ${userId}`);
      await sendTelegram(userId, '✅ WhatsApp connected!');
    }
    if (connection === 'close') {
      record.connectionState = 'close'; record.connected = false;
      if (record.pairingTimer) { clearTimeout(record.pairingTimer); record.pairingTimer = null; }
      if (record.stopped) return;
      const status = getCode(lastDisconnect?.error);
      console.log(`[WA] Closed ${userId}: ${status}`);

      if (status === DisconnectReason.loggedOut) {
        record.stopped = true; sessions.delete(userId);
        await fs.rm(authPath, { recursive: true, force: true });
        await sendTelegram(userId, '❌ WhatsApp logged out.\nUse /pair NUMBER again.');
        return;
      }
      if (record.reconnecting) return;
      if (record.reconnectCount >= 5) {
        record.stopped = true;
        await sendTelegram(userId, '⚠️ Reconnect failed. Use /status or /pair.');
        return;
      }
      record.reconnecting = true;
      const delay = status === DisconnectReason.restartRequired ? 1000 : 5000;
      const timer = setTimeout(async () => {
        reconnectTimers.delete(userId);
        if (record.stopped || sessions.get(userId) !== record) return;
        try {
          record.stopped = true;
          await connectWhatsApp(userId, record.phoneNumber, record.reconnectCount + 1);
        } catch (error) { await sendTelegram(userId, `❌ Reconnect failed: ${error.message}`); }
      }, delay);
      reconnectTimers.set(userId, timer);
    }
  });

  if (phoneNumber && !state.creds.registered) {
    record.pairingTimer = setTimeout(async () => {
      record.pairingTimer = null;
      if (!record.stopped && sessions.get(userId) === record && record.connectionState !== 'close') await requestPairingCode();
    }, 3500);
  }

  // ========================================
  // WHATSAPP COMMAND HANDLER
  // ========================================
  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;
    if (sessions.get(userId) !== record) return;

    for (const message of messages) {
      if (!message.message || message.key.fromMe) continue;
      const jid = message.key.remoteJid;
      if (!jid || jid === 'status@broadcast') continue;

      const messageText = message.message.conversation || message.message.extendedTextMessage?.text || message.message.imageMessage?.caption || message.message.videoMessage?.caption || '';
      if (!messageText.startsWith('.')) continue;

      const parts = messageText.slice(1).trim().split(/\s+/);
      const command = (parts.shift() || '').toLowerCase();
      const args = parts.join(' ');
      const reply = async response => await sock.sendMessage(jid, { text: String(response) }, { quoted: message });

      // Context helpers
      const isGroup = jid.endsWith('@g.us');
      const sender = message.key.participant || jid;
      const contextInfo = message.message?.extendedTextMessage?.contextInfo;
      let target = contextInfo?.mentionedJid?.[0] || contextInfo?.participant || (args.replace(/\D/g, '').length >= 7 ? `${args.replace(/\D/g, '')}@s.whatsapp.net` : null);
      
      let isAdmin = false, botIsAdmin = false, metadata = null;
      if (isGroup) {
        try {
          metadata = await sock.groupMetadata(jid);
          isAdmin = metadata.participants.find(p => cleanJid(p.id) === cleanJid(sender))?.admin !== null;
          botIsAdmin = metadata.participants.find(p => cleanJid(p.id) === cleanJid(sock.user.id))?.admin !== null;
        } catch {}
      }
      const requireAdmin = () => { if (!isAdmin || !botIsAdmin) throw new Error('Bot and sender must be admins.'); };
      const getSettings = (id) => { if (!groupSettings.has(id)) groupSettings.set(id, { antilink: false, antispam: false, rules: 'Be respectful.' }); return groupSettings.get(id); };

      try {
        // --- GROUP ADMIN & MODERATION ---
        if (isGroup) {
          if (['kick', 'promote', 'demote'].includes(command)) {
            requireAdmin();
            if (!target) return reply('Reply or mention user.');
            const action = command === 'kick' ? 'remove' : command;
            await sock.groupParticipantsUpdate(jid, [target], action);
            return reply(`✅ ${command} success.`);
          }
          if (command === 'add') {
            requireAdmin();
            const num = args.replace(/\D/g, '');
            if (num.length < 7) return reply('Usage: .add 2348012345678');
            const res = await sock.groupParticipantsUpdate(jid, [`${num}@s.whatsapp.net`], 'add');
            return reply('✅ Add request sent.');
          }
          if (command === 'mute') { requireAdmin(); await sock.groupSettingUpdate(jid, 'announcement'); return reply('🔇 Group muted.'); }
          if (command === 'unmute') { requireAdmin(); await sock.groupSettingUpdate(jid, 'not_announcement'); return reply('🔊 Group unmuted.'); }
          if (command === 'group') {
            requireAdmin();
            if (args === 'close') { await sock.groupSettingUpdate(jid, 'locked'); return reply('🔒 Group closed.'); }
            if (args === 'open') { await sock.groupSettingUpdate(jid, 'unlocked'); return reply('🔓 Group opened.'); }
            return reply('Usage: .group open/close');
          }
          if (command === 'subject') { requireAdmin(); await sock.groupUpdateSubject(jid, args); return reply('✅ Subject updated.'); }
          if (command === 'desc') { requireAdmin(); await sock.groupUpdateDescription(jid, args); return reply('✅ Desc updated.'); }
          if (command === 'link') { requireAdmin(); const code = await sock.groupInviteCode(jid); return reply(`https://chat.whatsapp.com/${code}`); }
          if (command === 'revoke') { requireAdmin(); await sock.groupRevokeInvite(jid); return reply('✅ Link revoked.'); }
          if (command === 'tagall' || command === 'hidetag') {
            requireAdmin();
            const mentions = metadata.participants.map(p => p.id);
            return sock.sendMessage(jid, { text: `📢 *ANNOUNCEMENT*\n\n${mentions.map(m => `@${m.split('@')[0]}`).join('\n')}`, mentions });
          }
          if (command === 'groupinfo' || command === 'gstatus') {
            return reply(`*NAME:* ${metadata.subject}\n*MEMBERS:* ${metadata.participants.length}\n*ADMINS:* ${metadata.participants.filter(p => p.admin).length}\n*DESC:* ${metadata.desc || 'None'}`);
          }
          if (command === 'members' || command === 'admins') {
            const list = metadata.participants.filter(p => command === 'admins' ? p.admin : true).map((p, i) => `${i + 1}. @${p.id.split('@')[0]}`);
            return sock.sendMessage(jid, { text: `*${command.toUpperCase()} (${list.length})*\n\n${list.join('\n')}`, mentions: metadata.participants.map(p => p.id) });
          }
          if (command === 'rules') return reply(`*RULES*\n\n${getSettings(jid).rules}`);
          if (command === 'setrules') { requireAdmin(); getSettings(jid).rules = args; return reply('✅ Rules updated.'); }
          if (command === 'antilink') { requireAdmin(); getSettings(jid).antilink = args === 'on'; return reply(`✅ Anti-link ${args}.`); }
          if (command === 'antispam') { requireAdmin(); getSettings(jid).antispam = args === 'on'; return reply(`✅ Anti-spam ${args}.`); }
          if (command === 'warn') {
            requireAdmin();
            if (!target) return reply('Mention user.');
            return reply(`⚠️ *WARNING ISSUED* for @${target.split('@')[0]}`, { mentions: [target] });
          }
          if (command === 'delete') {
            requireAdmin();
            const quoted = contextInfo?.stanzaId;
            const participant = contextInfo?.participant;
            if (!quoted || !participant) return reply('Reply to a message with .delete');
            await sock.sendMessage(jid, { delete: { remoteJid: jid, fromMe: false, id: quoted, participant } });
            return;
          }
        }

        // --- GENERAL & PRIVATE COMMANDS ---
        switch (command) {
          case 'menu': case 'help': return reply(getMenu());
          case 'ping': return reply('🏓 Pong!');
          case 'alive': return reply('🟢 Bot is online.');
          case 'status': return reply(record.connected ? '🟢 Connected.' : '🟡 Connecting.');
          case 'time': return reply(new Date().toLocaleString());
          case 'jid': return reply(`Chat ID: ${jid}`);
          case 'profile': case 'info': return reply(`Name: ${message.pushName || 'Unknown'}\nChat: ${jid}`);
          case 'echo': return reply(args || 'Usage: .echo TEXT');
          case 'quote': return reply(`“${args || 'Nothing'}”`);
          case 'reverse': return reply(args ? [...args].reverse().join('') : 'Usage: .reverse TEXT');
          case 'upper': return reply(args.toUpperCase() || 'Usage: .upper TEXT');
          case 'lower': return reply(args.toLowerCase() || 'Usage: .lower TEXT');
          case 'count': return reply(`Characters: ${args.length}\nWords: ${args.trim() ? args.trim().split(/\s+/).length : 0}`);
          case 'math': try { return reply(`Result: ${calculateMath(args)}`); } catch (e) { return reply(`❌ ${e.message}`); }
          case 'groups': {
            const groups = await sock.groupFetchAllParticipating();
            const names = Object.values(groups).map(g => g.subject);
            return reply(names.length ? names.join('\n') : 'No groups.');
          }
          case 'dice': return reply(`🎲 You rolled: ${Math.floor(Math.random() * 6) + 1}`);
          case 'flip': return reply(Math.random() < 0.5 ? 'Heads!' : 'Tails!');
          case 'joke': return reply(['Why do programmers prefer dark mode? Because light attracts bugs.', 'There are 10 types of people: binary and non-binary.'][Math.floor(Math.random() * 2)]);
          case 'fact': return reply(['Octopuses have three hearts.', 'Bananas are botanically berries.'][Math.floor(Math.random() * 2)]);
          case 'truth': return reply(['What is your biggest dream?', 'What is your funniest memory?'][Math.floor(Math.random() * 2)]);
          case 'dare': return reply(['Tell a funny story.', 'Name three things you are grateful for.'][Math.floor(Math.random() * 2)]);
          case 'riddle': return reply(['What has keys but cannot open locks? A piano.', 'What gets wetter as it dries? A towel.'][Math.floor(Math.random() * 2)]);
          case 'compliment': return reply(['You have great potential!', 'Keep being creative!'][Math.floor(Math.random() * 2)]);
          case 'insult': return reply(['Your code runs slower than a snail.', 'You debug with console.log.'][Math.floor(Math.random() * 2)]);
          case 'slap': case 'hug': case 'wave': case 'cry': case 'laugh': case 'dance': case 'run': case 'jump':
            return reply(`*${message.pushName || 'User'}* ${command}s ${target ? `@${target.split('@')[0]}` : 'the air!'}`);
          case 'choose': {
            const opts = args.split('|').map(x => x.trim()).filter(Boolean);
            return reply(opts.length >= 2 ? `My choice: ${opts[Math.floor(Math.random() * opts.length)]}` : 'Usage: .choose A | B');
          }
          default:
            return reply('❌ Unknown command. Send .menu');
        }
      } catch (error) {
        console.error('[WA COMMAND]', error);
        try { await reply(`❌ Error: ${error.message}`); } catch {}
      }
    }
  });
  return record;
}

// ==========================================
// TELEGRAM COMMANDS
// ==========================================
bot.command('start', async ctx => { if (isPrivate(ctx)) await ctx.reply(getMenu()); });
bot.command('menu', async ctx => { if (isPrivate(ctx)) await ctx.reply(getMenu()); });
bot.command('help', async ctx => { if (isPrivate(ctx)) await ctx.reply(getMenu()); });
bot.command('ping', async ctx => { if (isPrivate(ctx)) await ctx.reply('🏓 Pong!'); });
bot.command('alive', async ctx => { if (isPrivate(ctx)) await ctx.reply('🟢 Online.'); });
bot.command('owner', async ctx => { if (isPrivate(ctx)) await ctx.reply('🤖 V3 Bridge.'); });
bot.command('time', async ctx => { if (isPrivate(ctx)) await ctx.reply(new Date().toLocaleString()); });

bot.command('pair', async ctx => {
  if (!isPrivate(ctx)) return;
  const userId = String(ctx.from.id);
  const phone = String(ctx.match || '').replace(/\D/g, '');
  if (phone.length < 10 || phone.length > 15) return ctx.reply('Usage: /pair 234XXXXXXXXXX');
  if (locks.has(userId)) return ctx.reply('⏳ Already pairing.');

  const old = getRecord(userId);
  if (old?.connected || old?.state?.creds?.registered) return ctx.reply('Session exists. Use /logout first.');

  locks.add(userId);
  try {
    if (old) {
      old.stopped = true;
      if (old.pairingTimer) clearTimeout(old.pairingTimer);
      const timer = reconnectTimers.get(userId); if (timer) clearTimeout(timer);
      reconnectTimers.delete(userId);
      try { old.sock.end(new Error('Replacing')); } catch {}
      sessions.delete(userId);
    }
    await ctx.reply('⏳ Starting connection...');
    await connectWhatsApp(userId, phone);
  } catch (error) {
    await ctx.reply(`❌ Start failed: ${error.message}`);
  } finally {
    locks.delete(userId);
  }
});

bot.command('status', async ctx => {
  if (!isPrivate(ctx)) return;
  const record = getRecord(ctx.from.id);
  if (!record) return ctx.reply('🔴 No session. /pair NUMBER.');
  if (record.connected) return ctx.reply('🟢 Connected.');
  if (record.pairingCode) return ctx.reply('🟡 Code generated. Check above.');
  return ctx.reply('🟡 Connecting...');
});

bot.command('logout', async ctx => {
  if (!isPrivate(ctx)) return;
  const userId = String(ctx.from.id);
  const record = getRecord(userId);
  if (!record) return ctx.reply('No session.');

  record.stopped = true;
  if (record.pairingTimer) clearTimeout(record.pairingTimer);
  sessions.delete(userId);
  const timer = reconnectTimers.get(userId); if (timer) clearTimeout(timer);
  reconnectTimers.delete(userId);

  try {
    if (record.connected) await record.sock.logout();
    else record.sock.end(new Error('User logout'));
  } catch {}

  await fs.rm(getPath(userId), { recursive: true, force: true });
  await ctx.reply('✅ Logged out and files deleted.');
});

bot.command('send', async ctx => {
  if (!isPrivate(ctx)) return;
  const record = getRecord(ctx.from.id);
  if (!record?.connected) return ctx.reply('Connect WhatsApp first.');

  const input = String(ctx.match || '');
  const sep = input.indexOf('|');
  if (sep === -1) return ctx.reply('Usage: /send 234XXXXXXXXXX | Hello');

  const number = input.slice(0, sep).replace(/\D/g, '');
  const message = input.slice(sep + 1).trim();
  if (number.length < 10 || !message) return ctx.reply('Invalid number or msg.');

  try {
    await record.sock.sendMessage(`${number}@s.whatsapp.net`, { text: message });
    await ctx.reply('✅ Sent.');
  } catch { await ctx.reply('❌ Failed.'); }
});

// ==========================================
// RESTORE & SERVER
// ==========================================
async function restoreSessions() {
  console.log('[SYSTEM] Restoring...');
  const entries = await fs.readdir(SESSION_DIR, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) continue;
    const userId = entry.name;
    try {
      const { state } = await useMultiFileAuthState(getPath(userId));
      if (!state.creds.registered) continue;
      await connectWhatsApp(userId);
      console.log(`[SYSTEM] Restored ${userId}`);
    } catch (error) {
      console.error(`[RESTORE] ${userId}:`, error.message);
    }
  }
}

const server = http.createServer((req, res) => {
  res.setHeader('Content-Type', 'application/json');
  if (req.url === '/health') {
    res.writeHead(200);
    return res.end(JSON.stringify({ status: 'online', sessions: sessions.size, connected: [...sessions.values()].filter(r => r.connected).length }));
  }
  res.writeHead(200); res.end(JSON.stringify({ message: 'Online' }));
});

server.listen(PORT, '0.0.0.0', () => console.log(`[SERVER] Port ${PORT}`));

bot.catch(error => console.error('[TELEGRAM ERROR]', error.message));

async function start() {
  await bot.api.deleteWebhook({ drop_pending_updates: true });
  await bot.api.setMyCommands([
    { command: 'start', description: 'Start' }, { command: 'pair', description: 'Pair WA' },
    { command: 'status', description: 'Status' }, { command: 'send', description: 'Send msg' },
    { command: 'logout', description: 'Logout' }
  ]);
  await restoreSessions();
  console.log('[SYSTEM] Telegram polling...');
  await bot.start({ onStart: () => console.log('🚀 V3 ONLINE') });
}

start().catch(error => { console.error('[FATAL]', error); process.exit(1); });
