
import 'dotenv/config';

import makeWASocket, {
  DisconnectReason,
  useMultiFileAuthState
} from '@whiskeysockets/baileys';

import { Bot } from 'grammy';
import pino from 'pino';
import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';

// ==========================================
// MY WA HOST V3 CONFIGURATION
// ==========================================

const TOKEN = process.env.BOT_TOKEN;
const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = process.env.DATA_DIR || './sessions';

if (!TOKEN) throw new Error('BOT_TOKEN is missing');

const bot = new Bot(TOKEN);
const logger = pino({ level: 'silent' });
const SESSION_DIR = path.resolve(DATA_DIR);

await fs.mkdir(SESSION_DIR, { recursive: true });

const sessions = new Map();
const locks = new Set();
const reconnectTimers = new Map();

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const getPath = id => path.join(SESSION_DIR, String(id));

const getCode = error =>
  error?.output?.statusCode ??
  error?.statusCode ??
  null;

const isPrivate = ctx => ctx.chat?.type === 'private';

async function sendTelegram(id, message) {
  try {
    await bot.api.sendMessage(Number(id), message);
    return true;
  } catch (error) {
    console.error('[TELEGRAM SEND]', error.message);
    return false;
  }
}

function getRecord(id) {
  return sessions.get(String(id));
}

function getMenu() {
  return [
    '🚀 MY WA HOST V3',
    '',
    'TELEGRAM COMMANDS',
    '/start - Main menu',
    '/help - Help',
    '/pair NUMBER - Pair WhatsApp',
    '/status - Connection status',
    '/logout - Disconnect',
    '/send NUMBER | MESSAGE - Send message',
    '/ping - Test bot',
    '/alive - Server status',
    '/sessions - Your session',
    '/jid - Your WhatsApp ID',
    '/profile - WhatsApp profile',
    '/groups - List groups',
    '/contacts - Contact count',
    '/owner - Bot information',
    '/time - Current server time',
    '/menu - Command menu',
    '',
    'WHATSAPP COMMANDS',
    '.menu',
    '.help',
    '.ping',
    '.alive',
    '.owner',
    '.status',
    '.time',
    '.jid',
    '.profile',
    '.groups',
    '.contacts',
    '.info',
    '.echo TEXT',
    '.quote TEXT',
    '.reverse TEXT',
    '.upper TEXT',
    '.lower TEXT',
    '.count TEXT',
    '.math EXPRESSION',
    '',
    'Prefix: .'
  ].join('\n');
}

// ==========================================
// WHATSAPP CONNECTION
// ==========================================

async function connectWhatsApp(userId, phoneNumber = null) {
  userId = String(userId);

  const authPath = getPath(userId);

  await fs.mkdir(authPath, { recursive: true });

  const { state, saveCreds } =
    await useMultiFileAuthState(authPath);

  const sock = makeWASocket({
    auth: state,
    logger,
    browser: ['MY WA HOST', 'Chrome', '3.0.0'],
    markOnlineOnConnect: false,
    syncFullHistory: false,
    connectTimeoutMs: 60000,
    defaultQueryTimeoutMs: 60000,
    keepAliveIntervalMs: 25000
  });

  const record = {
    sock,
    state,
    phoneNumber,
    connected: false,
    stopped: false,
    pairingRequested: false,
    pairingCode: null,
    reconnecting: false
  };

  sessions.set(userId, record);

  console.log(`[WA] Socket started for ${userId}`);

  // Save credentials whenever they change.
  sock.ev.on('creds.update', async () => {
    try {
      await saveCreds();
    } catch (error) {
      console.error('[SAVE CREDS]', error.message);
    }
  });

  // ========================================
  // PAIRING CODE
  // ========================================

  if (phoneNumber && !state.creds.registered) {
    // Give the socket time to initialize before requesting.
    (async () => {
      await sleep(3000);

      if (record.stopped) return;
      if (sessions.get(userId) !== record) return;
      if (record.pairingRequested) return;

      record.pairingRequested = true;

      try {
        console.log(`[PAIR] Requesting code for ${userId}`);

        const code = await sock.requestPairingCode(phoneNumber);

        record.pairingCode = code;

        const delivered = await sendTelegram(
          userId,
          [
            '🔐 MY WA HOST - PAIRING CODE',
            '',
            `YOUR CODE: ${code}`,
            '',
            'HOW TO LINK:',
            '1. Open WhatsApp.',
            '2. Open Linked Devices.',
            '3. Select Link a Device.',
            '4. Select Link with phone number instead.',
            '5. Enter your pairing code.',
            '',
            '⚠️ Keep this code private.',
            '',
            'After linking, use /status.'
          ].join('\n')
        );

        if (!delivered) {
          console.error('[PAIR] Telegram delivery failed');
        } else {
          console.log(`[PAIR] Code delivered to ${userId}`);
        }

      } catch (error) {
        console.error('[PAIR ERROR]', error);

        await sendTelegram(
          userId,
          `❌ Pairing failed: ${error.message}\nTry /pair again.`
        );

        record.stopped = true;

        if (sessions.get(userId) === record) {
          sessions.delete(userId);
        }

        try {
          sock.end(error);
        } catch {}
      }
    })();
  }

  // ========================================
  // CONNECTION EVENTS
  // ========================================

  sock.ev.on('connection.update', async update => {
    if (sessions.get(userId) !== record) return;

    const { connection, lastDisconnect } = update;

    if (connection === 'connecting') {
      console.log(`[WA] Connecting ${userId}`);
    }

    if (connection === 'open') {
      record.connected = true;
      record.reconnecting = false;

      console.log(`[WA] Connected ${userId}`);

      await sendTelegram(
        userId,
        '✅ WhatsApp connected successfully!\nUse /status to check your session.'
      );
    }

    if (connection === 'close') {
      record.connected = false;

      if (record.stopped) return;

      const status = getCode(lastDisconnect?.error);

      console.log(`[WA] Closed ${userId}: ${status}`);

      if (status === DisconnectReason.loggedOut) {
        record.stopped = true;

        if (sessions.get(userId) === record) {
          sessions.delete(userId);
        }

        await fs.rm(authPath, {
          recursive: true,
          force: true
        });

        await sendTelegram(
          userId,
          '❌ WhatsApp logged out. Use /pair to connect again.'
        );

        return;
      }

      if (record.reconnecting) return;

      record.reconnecting = true;

      const oldTimer = reconnectTimers.get(userId);
      if (oldTimer) clearTimeout(oldTimer);

      const delay =
        status === DisconnectReason.restartRequired ? 1000 : 5000;

      const timer = setTimeout(async () => {
        reconnectTimers.delete(userId);

        if (record.stopped) return;
        if (sessions.get(userId) !== record) return;

        try {
          await connectWhatsApp(userId, null);
        } catch (error) {
          record.reconnecting = false;
          console.error('[RECONNECT]', error.message);
        }
      }, delay);

      reconnectTimers.set(userId, timer);
    }
  });

  // ========================================
  // INCOMING WHATSAPP COMMANDS
  // ========================================

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;
    if (sessions.get(userId) !== record) return;

    for (const message of messages) {
      if (!message.message || message.key.fromMe) continue;

      const jid = message.key.remoteJid;

      if (!jid || jid === 'status@broadcast') continue;

      const text =
        message.message.conversation ||
        message.message.extendedTextMessage?.text ||
        message.message.imageMessage?.caption ||
        message.message.videoMessage?.caption ||
        '';

      if (!text.startsWith('.')) continue;

      const parts = text.slice(1).trim().split(/\s+/);
      const command = (parts.shift() || '').toLowerCase();
      const args = parts.join(' ');
      const reply = async response => {
        await sock.sendMessage(jid, { text: response }, {
          quoted: message
        });
      };

      try {
        switch (command) {
          case 'menu':
          case 'help':
            await reply(getMenu());
            break;

          case 'ping':
            await reply('🏓 Pong! WhatsApp bot is responding.');
            break;

          case 'alive':
            await reply('🟢 MY WA HOST V3 is online.');
            break;

          case 'owner':
            await reply('🤖 MY WA HOST V3\nManaged through Telegram.');
            break;

          case 'status':
            await reply(record.connected
              ? '🟢 WhatsApp connected.'
              : '🟡 WhatsApp reconnecting.');
            break;

          case 'time':
            await reply(new Date().toLocaleString());
            break;

          case 'jid':
            await reply(`Chat ID: ${jid}`);
            break;

          case 'profile':
          case 'info': {
            const name = message.pushName || 'Unknown';
            await reply(`Profile name: ${name}\nChat: ${jid}`);
            break;
          }

          case 'echo':
            await reply(args || 'Usage: .echo your text');
            break;

          case 'quote':
            await reply(`“${args || 'Nothing supplied'}”`);
            break;

          case 'reverse':
            await reply(args ? [...args].reverse().join('') : 'Usage: .reverse TEXT');
            break;

          case 'upper':
            await reply(args ? args.toUpperCase() : 'Usage: .upper TEXT');
            break;

          case 'lower':
            await reply(args ? args.toLowerCase() : 'Usage: .lower TEXT');
            break;

          case 'count':
            await reply(`Characters: ${args.length}\nWords: ${args.trim() ? args.trim().split(/\s+/).length : 0}`);
            break;

          case 'groups': {
            const groups = await sock.groupFetchAllParticipating();
            const names = Object.values(groups).map(g => g.subject);
            await reply(names.length
              ? `YOUR GROUPS\n\n${names.map((n, i) => `${i + 1}. ${n}`).join('\n')}`
              : 'No groups found.');
            break;
          }

          case 'contacts': {
            const contacts = Object.keys(record.state?.contacts || {});
            await reply(`Saved contact entries: ${contacts.length}`);
            break;
          }

          case 'math': {
            if (!/^[\d+\-*/().%\s]+$/.test(args)) {
              await reply('Only basic arithmetic is supported.');
              break;
            }

            // No eval or Function execution.
            const tokens = args.match(/\d+(?:\.\d+)?|[()+\-*/%]/g) || [];
            if (tokens.join('') !== args.replace(/\s/g, '')) {
              await reply('Invalid arithmetic expression.');
              break;
            }

            // Safe arithmetic parser.
            const calculate = expression => {
              let index = 0;

              function primary() {
                const token = tokens[index++];

                if (token === '(') {
                  const value = sum();
                  if (tokens[index++] !== ')') throw Error('Missing )');
                  return value;
                }

                if (token === '-') return -primary();
                if (token === '+') return primary();

                const number = Number(token);
                if (!Number.isFinite(number)) throw Error('Invalid number');
                return number;
              }

              function product() {
                let value = primary();

                while (['*', '/', '%'].includes(tokens[index])) {
                  const operator = tokens[index++];
                  const next = primary();

                  if ((operator === '/' || operator === '%') && next === 0) {
                    throw Error('Division by zero');
                  }

                  if (operator === '*') value *= next;
                  if (operator === '/') value /= next;
                  if (operator === '%') value %= next;
                }

                return value;
              }

              function sum() {
                let value = product();

                while (['+', '-'].includes(tokens[index])) {
                  const operator = tokens[index++];
                  const next = product();
                  value = operator === '+' ? value + next : value - next;
                }

                return value;
              }

              const result = sum();
              if (index !== tokens.length || !Number.isFinite(result)) {
                throw Error('Invalid expression');
              }

              return result;
            };

            try {
              await reply(`Result: ${calculate(args)}`);
            } catch {
              await reply('Invalid arithmetic expression.');
            }
            break;
          }

          default:
            await reply('Unknown command. Send .menu to see commands.');
        }
      } catch (error) {
        console.error('[WA COMMAND]', command, error);
        await reply('❌ Command failed. Please try again.');
      }
    }
  });

  return record;
}

// ==========================================
// TELEGRAM COMMANDS
// ==========================================

bot.command('start', async ctx => {
  if (!isPrivate(ctx)) return;
  await ctx.reply(getMenu());
});

bot.command('menu', async ctx => {
  if (!isPrivate(ctx)) return;
  await ctx.reply(getMenu());
});

bot.command('help', async ctx => {
  if (!isPrivate(ctx)) return;
  await ctx.reply(getMenu());
});

bot.command('ping', async ctx => {
  if (!isPrivate(ctx)) return;
  await ctx.reply('🏓 MY WA HOST V3 is responding!');
});

bot.command('alive', async ctx => {
  if (!isPrivate(ctx)) return;
  await ctx.reply('🟢 MY WA HOST V3 is online.');
});

bot.command('owner', async ctx => {
  if (!isPrivate(ctx)) return;
  await ctx.reply('🤖 MY WA HOST V3\nTelegram-controlled WhatsApp bot.');
});

bot.command('time', async ctx => {
  if (!isPrivate(ctx)) return;
  await ctx.reply(new Date().toLocaleString());
});

bot.command('pair', async ctx => {
  if (!isPrivate(ctx)) return;

  const userId = String(ctx.from.id);
  const phone = String(ctx.match || '').replace(/\D/g, '');

  if (phone.length < 10 || phone.length > 15) {
    return ctx.reply('Usage: /pair 234XXXXXXXXXX');
  }

  if (locks.has(userId)) {
    return ctx.reply('⏳ Pairing is already being started.');
  }

  const old = getRecord(userId);

  if (old?.connected || old?.state.creds.registered) {
    return ctx.reply('An existing WhatsApp session is active or connecting. Use /status.');
  }

  if (old) {
    old.stopped = true;
    try { old.sock.end(new Error('New pairing requested')); } catch {}
    sessions.delete(userId);
  }

  locks.add(userId);

  await ctx.reply('⏳ Starting WhatsApp connection. Your pairing code will arrive here.');

  try {
    await connectWhatsApp(userId, phone);
  } catch (error) {
    console.error('[PAIR]', error);
    await ctx.reply(`❌ Pairing could not start: ${error.message}`);
  } finally {
    locks.delete(userId);
  }
});

bot.command('status', async ctx => {
  if (!isPrivate(ctx)) return;

  const record = getRecord(ctx.from.id);

  if (!record) {
    return ctx.reply('🔴 No WhatsApp session. Use /pair NUMBER.');
  }

  if (record.connected) {
    return ctx.reply('🟢 WhatsApp connected.');
  }

  if (record.pairingCode) {
    return ctx.reply('🟡 Pairing code delivered. Enter it in WhatsApp.');
  }

  return ctx.reply('🟡 WhatsApp is connecting or waiting for pairing.');
});

bot.command('logout', async ctx => {
  if (!isPrivate(ctx)) return;

  const userId = String(ctx.from.id);
  const record = getRecord(userId);

  if (!record) {
    return ctx.reply('No WhatsApp session found.');
  }

  record.stopped = true;
  sessions.delete(userId);

  const timer = reconnectTimers.get(userId);
  if (timer) clearTimeout(timer);
  reconnectTimers.delete(userId);

  try {
    if (record.connected) {
      await record.sock.logout();
    } else {
      record.sock.end(new Error('User logout'));
    }
  } catch (error) {
    console.error('[LOGOUT]', error.message);
  }

  await fs.rm(getPath(userId), {
    recursive: true,
    force: true
  });

  await ctx.reply('✅ WhatsApp session disconnected.');
});

bot.command('sessions', async ctx => {
  if (!isPrivate(ctx)) return;

  const record = getRecord(ctx.from.id);

  await ctx.reply(record
    ? `Your session: ${record.connected ? 'Connected' : 'Connecting'}`
    : 'You have no active session.');
});

bot.command('send', async ctx => {
  if (!isPrivate(ctx)) return;

  const record = getRecord(ctx.from.id);

  if (!record?.connected) {
    return ctx.reply('Connect WhatsApp first using /pair.');
  }

  const input = String(ctx.match || '');
  const separator = input.indexOf('|');

  if (separator === -1) {
    return ctx.reply('Usage: /send 234XXXXXXXXXX | Hello');
  }

  const number = input.slice(0, separator).replace(/\D/g, '');
  const message = input.slice(separator + 1).trim();

  if (number.length < 10 || !message) {
    return ctx.reply('Invalid number or empty message.');
  }

  try {
    await record.sock.sendMessage(`${number}@s.whatsapp.net`, {
      text: message
    });

    await ctx.reply('✅ Message sent.');
  } catch (error) {
    console.error('[SEND]', error);
    await ctx.reply('❌ Message could not be sent.');
  }
});

bot.command('jid', async ctx => {
  if (!isPrivate(ctx)) return;

  const record = getRecord(ctx.from.id);

  if (!record?.connected) return ctx.reply('WhatsApp is not connected.');

  const user = record.sock.user;

  await ctx.reply(`WhatsApp ID: ${user?.id || 'Unavailable'}`);
});

bot.command('profile', async ctx => {
  if (!isPrivate(ctx)) return;

  const record = getRecord(ctx.from.id);

  if (!record?.connected) return ctx.reply('WhatsApp is not connected.');

  const user = record.sock.user;

  await ctx.reply(
    `Name: ${user?.name || 'Unknown'}\nID: ${user?.id || 'Unknown'}`
  );
});

bot.command('groups', async ctx => {
  if (!isPrivate(ctx)) return;

  const record = getRecord(ctx.from.id);

  if (!record?.connected) return ctx.reply('WhatsApp is not connected.');

  try {
    const groups = await record.sock.groupFetchAllParticipating();
    const list = Object.values(groups).map((g, i) => `${i + 1}. ${g.subject}`);

    await ctx.reply(list.length ? list.join('\n') : 'No groups found.');
  } catch {
    await ctx.reply('Could not load groups.');
  }
});

bot.command('contacts', async ctx => {
  if (!isPrivate(ctx)) return;

  const record = getRecord(ctx.from.id);

  if (!record?.connected) return ctx.reply('WhatsApp is not connected.');

  await ctx.reply('Contact information is available as WhatsApp messages and sync events; a complete contact directory is not currently stored.');
});

// ==========================================
// SESSION RESTORATION
// ==========================================

async function restoreSessions() {
  console.log('[SYSTEM] Restoring sessions...');

  const entries = await fs.readdir(
    SESSION_DIR,
    { withFileTypes: true }
  );

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;

    const userId = entry.name;

    if (!/^\d+$/.test(userId)) continue;

    try {
      const { state } = await useMultiFileAuthState(getPath(userId));

      if (!state.creds.registered) {
        console.log(`[SYSTEM] Incomplete session skipped: ${userId}`);
        continue;
      }

      await connectWhatsApp(userId);
      console.log(`[SYSTEM] Restored ${userId}`);
    } catch (error) {
      console.error(`[RESTORE] ${userId}:`, error.message);
    }
  }
}

// ==========================================
// HEALTH SERVER
// ==========================================

const server = http.createServer((req, res) => {
  res.setHeader('Content-Type', 'application/json');

  if (req.url === '/health') {
    res.writeHead(200);
    return res.end(JSON.stringify({
      status: 'online',
      name: 'MY WA HOST V3',
      sessions: sessions.size
    }));
  }

  res.writeHead(200);
  res.end(JSON.stringify({ message: 'MY WA HOST V3 online' }));
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[SERVER] Listening on ${PORT}`);
});

// ==========================================
// TELEGRAM STARTUP
// ==========================================

bot.catch(error => {
  console.error('[TELEGRAM ERROR]', error.message);
});

async function start() {
  await bot.api.deleteWebhook({
    drop_pending_updates: true
  });

  await bot.api.setMyCommands([
    { command: 'start', description: 'Start bot' },
    { command: 'menu', description: 'Show commands' },
    { command: 'help', description: 'Help' },
    { command: 'pair', description: 'Pair WhatsApp' },
    { command: 'status', description: 'WhatsApp status' },
    { command: 'logout', description: 'Disconnect WhatsApp' },
    { command: 'send', description: 'Send WhatsApp message' },
    { command: 'ping', description: 'Test bot' },
    { command: 'alive', description: 'Server status' },
    { command: 'sessions', description: 'Your session' },
    { command: 'jid', description: 'WhatsApp ID' },
    { command: 'profile', description: 'WhatsApp profile' },
    { command: 'groups', description: 'List groups' },
    { command: 'contacts', description: 'Contact information' },
    { command: 'owner', description: 'Bot information' },
    { command: 'time', description: 'Server time' }
  ]);

  await restoreSessions();

  console.log('[SYSTEM] Starting Telegram polling...');

  await bot.start({
    onStart: () => console.log('MY WA HOST V3 ONLINE')
  });
}

start().catch(error => {
  console.error('[FATAL]', error);
  process.exit(1);
});
