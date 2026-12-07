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
const DATA_DIR = path.resolve(process.env.DATA_DIR || './sessions');

if (!TOKEN) {
  throw new Error('BOT_TOKEN is missing from environment variables.');
}

if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  throw new Error('PORT is invalid.');
}

const bot = new Bot(TOKEN);
const logger = pino({ level: 'silent' });

await fs.mkdir(DATA_DIR, { recursive: true });

const sessions = new Map();
const locks = new Set();
const reconnectTimers = new Map();
const groupSettings = new Map();
const groupWarnings = new Map();

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const authPathFor = id => path.join(DATA_DIR, String(id));
const getRecord = id => sessions.get(String(id));
const statusCode = error =>
  error?.output?.statusCode ?? error?.statusCode ?? null;

const isPrivate = ctx => ctx.chat?.type === 'private';

const cleanJid = jid => String(jid || '').split(':')[0];

const digitsOnly = value =>
  String(value || '').replace(/\D/g, '');

async function sendTelegram(id, message) {
  try {
    await bot.api.sendMessage(Number(id), String(message));
    return true;
  } catch (error) {
    console.error('[TELEGRAM SEND]', error.message);
    return false;
  }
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
  if (!expression || expression.length > 100) {
    throw new Error('Invalid expression');
  }

  if (!/^[\d+\-*/().%\s]+$/.test(expression)) {
    throw new Error('Only basic arithmetic supported.');
  }

  const tokens =
    expression.match(/\d+(?:\.\d+)?|[()+\-*/%]/g) || [];

  if (tokens.join('') !== expression.replace(/\s/g, '')) {
    throw new Error('Invalid expression');
  }

  let index = 0;

  function primary() {
    const token = tokens[index++];

    if (token === '(') {
      const value = sum();

      if (tokens[index++] !== ')') {
        throw new Error('Missing bracket');
      }

      return value;
    }

    if (token === '-') return -primary();
    if (token === '+') return primary();

    const number = Number(token);

    if (!Number.isFinite(number)) {
      throw new Error('Invalid number');
    }

    return number;
  }

  function product() {
    let value = primary();

    while (['*', '/', '%'].includes(tokens[index])) {
      const op = tokens[index++];
      const next = primary();

      if ((op === '/' || op === '%') && next === 0) {
        throw new Error('Division by zero');
      }

      value =
        op === '*' ? value * next :
        op === '/' ? value / next :
        value % next;
    }

    return value;
  }

  function sum() {
    let value = product();

    while (['+', '-'].includes(tokens[index])) {
      const op = tokens[index++];
      const next = product();

      value = op === '+' ? value + next : value - next;
    }

    return value;
  }

  const result = sum();

  if (index !== tokens.length || !Number.isFinite(result)) {
    throw new Error('Invalid expression');
  }

  return result;
}

// ==========================================
// GROUP SETTINGS
// ==========================================

function settingsFor(jid) {
  if (!groupSettings.has(jid)) {
    groupSettings.set(jid, {
      antilink: false,
      antispam: false,
      rules: 'Be respectful.'
    });
  }

  return groupSettings.get(jid);
}

// ==========================================
// WHATSAPP CONNECTION
// ==========================================

async function connectWhatsApp(
  userId,
  phoneNumber = null,
  reconnectCount = 0
) {
  userId = String(userId);

  const authPath = authPathFor(userId);

  await fs.mkdir(authPath, { recursive: true });

  const { state, saveCreds } =
    await useMultiFileAuthState(authPath);

  const sock = makeWASocket({
    auth: state,
    logger,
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
    connectionState: 'connecting',
    pairingRequested: false,
    pairingCode: null,
    pairingTimer: null,
    reconnecting: false,
    reconnectCount
  };

  sessions.set(userId, record);

  console.log(`[WA] Socket started for ${userId}`);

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

  async function requestPairingCode() {
    if (
      !phoneNumber ||
      state.creds.registered ||
      record.stopped ||
      record.pairingRequested ||
      sessions.get(userId) !== record
    ) {
      return;
    }

    record.pairingRequested = true;

    try {
      console.log(`[PAIR] Requesting code for ${userId}`);

      const code = await sock.requestPairingCode(phoneNumber);

      if (
        record.stopped ||
        sessions.get(userId) !== record
      ) {
        return;
      }

      record.pairingCode = code;

      await sendTelegram(
        userId,
        `🔐 WHATSAPP PAIRING CODE\n\n${code}\n\n` +
        `1. Open WhatsApp.\n` +
        `2. Go to Linked Devices.\n` +
        `3. Select Link with phone number.\n` +
        `4. Enter this code.`
      );

    } catch (error) {
      record.pairingRequested = false;
      record.pairingCode = null;

      console.error('[PAIR ERROR]', error);

      await sendTelegram(
        userId,
        `❌ Pairing failed: ${error.message}`
      );
    }
  }

  // ========================================
  // CONNECTION UPDATE
  // ========================================

  sock.ev.on('connection.update', async update => {
    if (
      sessions.get(userId) !== record ||
      record.stopped
    ) {
      return;
    }

    const { connection, lastDisconnect, qr } = update;

    if (connection === 'connecting' || qr) {
      record.connectionState = 'connecting';

      if (
        phoneNumber &&
        !state.creds.registered &&
        !record.pairingRequested
      ) {
        await sleep(1500);

        if (
          !record.stopped &&
          sessions.get(userId) === record &&
          !state.creds.registered
        ) {
          await requestPairingCode();
        }
      }
    }

    if (connection === 'open') {
      record.connectionState = 'open';
      record.connected = true;
      record.reconnecting = false;
      record.reconnectCount = 0;

      if (record.pairingTimer) {
        clearTimeout(record.pairingTimer);
        record.pairingTimer = null;
      }

      console.log(`[WA] Connected ${userId}`);

      await sendTelegram(
        userId,
        '✅ WhatsApp connected!'
      );
    }

    if (connection === 'close') {
      record.connectionState = 'close';
      record.connected = false;

      if (record.pairingTimer) {
        clearTimeout(record.pairingTimer);
        record.pairingTimer = null;
      }

      if (record.stopped) return;

      const code = statusCode(lastDisconnect?.error);

      console.log(`[WA] Closed ${userId}: ${code}`);

      if (code === DisconnectReason.loggedOut) {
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
          '❌ WhatsApp logged out.\nUse /pair NUMBER again.'
        );

        return;
      }

      if (record.reconnecting) return;

      if (record.reconnectCount >= 5) {
        record.stopped = true;

        await sendTelegram(
          userId,
          '⚠️ Reconnect limit reached. Use /status or /pair NUMBER.'
        );

        return;
      }

      record.reconnecting = true;

      const delay =
        code === DisconnectReason.restartRequired
          ? 1200
          : 5000;

      const timer = setTimeout(async () => {
        reconnectTimers.delete(userId);

        if (
          record.stopped ||
          sessions.get(userId) !== record
        ) {
          return;
        }

        record.stopped = true;

        try {
          await connectWhatsApp(
            userId,
            record.phoneNumber,
            record.reconnectCount + 1
          );
        } catch (error) {
          await sendTelegram(
            userId,
            `❌ Reconnect failed: ${error.message}`
          );
        }
      }, delay);

      const oldTimer = reconnectTimers.get(userId);

      if (oldTimer) clearTimeout(oldTimer);

      reconnectTimers.set(userId, timer);
    }
  });

  // ========================================
  // WHATSAPP COMMAND HANDLER
  // ========================================

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (
      type !== 'notify' ||
      sessions.get(userId) !== record ||
      record.stopped
    ) {
      return;
    }

    for (const message of messages) {
      if (!message.message || message.key.fromMe) continue;

      const jid = message.key.remoteJid;

      if (!jid || jid === 'status@broadcast') continue;

      const messageText =
        message.message.conversation ||
        message.message.extendedTextMessage?.text ||
        message.message.imageMessage?.caption ||
        message.message.videoMessage?.caption ||
        '';

      if (!messageText.startsWith('.')) continue;

      const parts = messageText.slice(1).trim().split(/\s+/);
      const command = (parts.shift() || '').toLowerCase();
      const args = parts.join(' ');

      const reply = async (response, options = {}) => {
        return sock.sendMessage(
          jid,
          {
            text: String(response),
            ...options
          },
          { quoted: message }
        );
      };

      const isGroup = jid.endsWith('@g.us');
      const sender = message.key.participant || jid;

      const contextInfo =
        message.message?.extendedTextMessage?.contextInfo ||
        message.message?.imageMessage?.contextInfo ||
        message.message?.videoMessage?.contextInfo;

      let target =
        contextInfo?.mentionedJid?.[0] ||
        contextInfo?.participant ||
        null;

      if (
        !target &&
        digitsOnly(args).length >= 7 &&
        [
          'add', 'kick', 'promote', 'demote',
          'warn', 'warnings', 'resetwarn', 'slap', 'hug'
        ].includes(command)
      ) {
        target = `${digitsOnly(args)}@s.whatsapp.net`;
      }

      let isAdmin = false;
      let botIsAdmin = false;
      let metadata = null;

      if (isGroup) {
        try {
          metadata = await sock.groupMetadata(jid);

          const senderParticipant =
            metadata?.participants?.find(
              p => cleanJid(p.id) === cleanJid(sender)
            );

          const botParticipant =
            metadata?.participants?.find(
              p => cleanJid(p.id) === cleanJid(sock.user?.id)
            );

          isAdmin = Boolean(senderParticipant?.admin);
          botIsAdmin = Boolean(botParticipant?.admin);

        } catch (error) {
          console.error('[GROUP METADATA]', error.message);
        }
      }

      const requireAdmin = () => {
        if (!isGroup) {
          throw new Error('This command only works in groups.');
        }

        if (!isAdmin || !botIsAdmin) {
          throw new Error(
            'You and the bot must be group admins.'
          );
        }
      };

      try {

        // ====================================
        // GROUP ADMIN COMMANDS
        // ====================================

        if (isGroup) {

          if (['kick', 'promote', 'demote'].includes(command)) {
            requireAdmin();

            if (!target) {
              return reply('Reply to or mention a user.');
            }

            const action =
              command === 'kick' ? 'remove' : command;

            await sock.groupParticipantsUpdate(
              jid,
              [target],
              action
            );

            return reply(`✅ ${command} successful.`);
          }

          if (command === 'add') {
            requireAdmin();

            const number = digitsOnly(args);

            if (number.length < 7 || number.length > 15) {
              return reply('Usage: .add 2348012345678');
            }

            await sock.groupParticipantsUpdate(
              jid,
              [`${number}@s.whatsapp.net`],
              'add'
            );

            return reply(
              '✅ Add request sent. WhatsApp may require the person to accept an invite.'
            );
          }

          if (command === 'mute') {
            requireAdmin();

            await sock.groupSettingUpdate(
              jid,
              'announcement'
            );

            return reply('🔇 Group muted.');
          }

          if (command === 'unmute') {
            requireAdmin();

            await sock.groupSettingUpdate(
              jid,
              'not_announcement'
            );

            return reply('🔊 Group unmuted.');
          }

          if (command === 'group') {
            requireAdmin();

            if (args.toLowerCase() === 'close') {
              await sock.groupSettingUpdate(jid, 'locked');

              return reply('🔒 Group info editing closed.');
            }

            if (args.toLowerCase() === 'open') {
              await sock.groupSettingUpdate(jid, 'unlocked');

              return reply('🔓 Group info editing opened.');
            }

            return reply('Usage: .group open / .group close');
          }

          if (command === 'subject') {
            requireAdmin();

            if (!args) {
              return reply('Usage: .subject NEW NAME');
            }

            await sock.groupUpdateSubject(jid, args);

            return reply('✅ Subject updated.');
          }

          if (command === 'desc') {
            requireAdmin();

            await sock.groupUpdateDescription(jid, args);

            return reply('✅ Description updated.');
          }

          if (command === 'link') {
            requireAdmin();

            const code = await sock.groupInviteCode(jid);

            return reply(
              `https://chat.whatsapp.com/${code}`
            );
          }

          if (command === 'revoke') {
            requireAdmin();

            await sock.groupRevokeInvite(jid);

            return reply('✅ Invite link revoked.');
          }

          if (command === 'tagall' || command === 'hidetag') {
            requireAdmin();

            const participants =
              metadata?.participants || [];

            const mentions = participants.map(p => p.id);

            const text =
              command === 'hidetag'
                ? (args || '📢 Announcement')
                : `📢 *ANNOUNCEMENT*\n\n${
                    mentions.map(
                      m => `@${m.split('@')[0]}`
                    ).join('\n')
                  }${args ? `\n\n${args}` : ''}`;

            return sock.sendMessage(jid, {
              text,
              mentions
            });
          }

          if (command === 'groupinfo' || command === 'gstatus') {
            if (!metadata) {
              return reply('Could not fetch group information.');
            }

            return reply(
              `*NAME:* ${metadata.subject}\n` +
              `*MEMBERS:* ${metadata.participants.length}\n` +
              `*ADMINS:* ${metadata.participants.filter(p => p.admin).length}\n` +
              `*DESC:* ${metadata.desc || 'None'}`
            );
          }

          if (command === 'members' || command === 'admins') {
            if (!metadata) {
              return reply('Could not fetch group members.');
            }

            const selected = metadata.participants.filter(
              p => command === 'admins' ? Boolean(p.admin) : true
            );

            const lines = selected.map(
              (p, i) => `${i + 1}. @${p.id.split('@')[0]}`
            );

            return sock.sendMessage(jid, {
              text:
                `*${command.toUpperCase()} (${lines.length})*\n\n` +
                `${lines.join('\n') || 'None'}`,
              mentions: selected.map(p => p.id)
            });
          }

          if (command === 'rules') {
            return reply(
              `*RULES*\n\n${settingsFor(jid).rules}`
            );
          }

          if (command === 'setrules') {
            requireAdmin();

            if (!args) {
              return reply('Usage: .setrules YOUR RULES');
            }

            settingsFor(jid).rules = args;

            return reply('✅ Rules updated.');
          }

          if (command === 'antilink') {
            requireAdmin();

            if (!['on', 'off'].includes(args.toLowerCase())) {
              return reply('Usage: .antilink on/off');
            }

            settingsFor(jid).antilink =
              args.toLowerCase() === 'on';

            return reply(
              `✅ Anti-link setting: ${args.toLowerCase()}.`
            );
          }

          if (command === 'antispam') {
            requireAdmin();

            if (!['on', 'off'].includes(args.toLowerCase())) {
              return reply('Usage: .antispam on/off');
            }

            settingsFor(jid).antispam =
              args.toLowerCase() === 'on';

            return reply(
              `✅ Anti-spam setting: ${args.toLowerCase()}.`
            );
          }

          if (command === 'warn') {
            requireAdmin();

            if (!target) {
              return reply('Mention or reply to the user.');
            }

            const key = `${jid}:${cleanJid(target)}`;

            const count =
              (groupWarnings.get(key) || 0) + 1;

            groupWarnings.set(key, count);

            return reply(
              `⚠️ *WARNING ISSUED*\n` +
              `User: @${target.split('@')[0]}\n` +
              `Warnings: ${count}`,
              { mentions: [target] }
            );
          }

          if (command === 'warnings') {
            if (!target) target = sender;

     
