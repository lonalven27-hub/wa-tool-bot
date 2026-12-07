
import 'dotenv/config';

import * as baileys from '@whiskeysockets/baileys';
import { Bot } from 'grammy';
import pino from 'pino';

import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';

// ==========================================
// CONFIGURATION
// ==========================================

const BOT_TOKEN = process.env.BOT_TOKEN;
const PORT = Number(process.env.PORT || 3000);

if (!BOT_TOKEN) {
    throw new Error('BOT_TOKEN is missing from environment variables.');
}

const makeWASocket =
    baileys.default?.default ||
    baileys.default ||
    baileys.makeWASocket;

const useMultiFileAuthState =
    baileys.useMultiFileAuthState;

const DisconnectReason =
    baileys.DisconnectReason;

if (!makeWASocket || !useMultiFileAuthState) {
    throw new Error('Baileys initialization failed.');
}

const bot = new Bot(BOT_TOKEN);

const logger = pino({
    level: 'silent'
});

const SESSION_DIR = path.join(
    process.cwd(),
    'sessions'
);

await fs.mkdir(SESSION_DIR, {
    recursive: true
});

// One WhatsApp session per Telegram user.
const sessions = new Map();

// ==========================================
// UTILITIES
// ==========================================

function sessionPath(userId) {
    return path.join(SESSION_DIR, String(userId));
}

function getStatusCode(error) {
    return (
        error?.output?.statusCode ??
        error?.statusCode ??
        null
    );
}

async function notify(userId, message) {
    try {
        await bot.api.sendMessage(
            Number(userId),
            message
        );
    } catch (error) {
        console.error(
            'Telegram notification failed:',
            error.message
        );
    }
}

function waitForConnecting(sock, timeout = 15000) {
    return new Promise((resolve, reject) => {
        let finished = false;

        const cleanup = () => {
            clearTimeout(timer);

            sock.ev.removeListener(
                'connection.update',
                onUpdate
            );
        };

        const onUpdate = ({ connection, qr }) => {
            if (connection === 'connecting' || qr) {
                if (finished) return;

                finished = true;
                cleanup();
                resolve();
            }
        };

        const timer = setTimeout(() => {
            if (finished) return;

            finished = true;
            cleanup();

            reject(
                new Error('WhatsApp connection timed out.')
            );
        }, timeout);

        sock.ev.on(
            'connection.update',
            onUpdate
        );
    });
}

// ==========================================
// WHATSAPP CONNECTION
// ==========================================

async function connectWhatsApp(
    userId,
    phoneNumber = null,
    restoring = false
) {
    userId = String(userId);

    const authFolder = sessionPath(userId);

    await fs.mkdir(authFolder, {
        recursive: true
    });

    const { state, saveCreds } =
        await useMultiFileAuthState(authFolder);

    const sock = makeWASocket({
        auth: state,

        logger,

        browser: [
            'MY WA HOST',
            'Chrome',
            '1.0.0'
        ],

        markOnlineOnConnect: false,

        syncFullHistory: false,

        connectTimeoutMs: 60000,

        defaultQueryTimeoutMs: 60000,

        keepAliveIntervalMs: 25000
    });

    const record = {
        sock,
        state,
        connected: false,
        stopped: false,
        reconnecting: false
    };

    sessions.set(userId, record);

    // Save WhatsApp authentication updates.
    sock.ev.on('creds.update', async () => {
        try {
            await saveCreds();
        } catch (error) {
            console.error(
                'Session save error:',
                error.message
            );
        }
    });

    // ======================================
    // CONNECTION EVENTS
    // ======================================

    sock.ev.on(
        'connection.update',
        async (update) => {
            const {
                connection,
                lastDisconnect
            } = update;

            if (sessions.get(userId) !== record) {
                return;
            }

            if (connection === 'open') {
                record.connected = true;

                console.log(
                    `WhatsApp connected: ${userId}`
                );

                await notify(
                    userId,
                    '✅ Your WhatsApp is connected successfully!'
                );
            }

            if (connection === 'close') {
                record.connected = false;

                if (record.stopped) return;

                const statusCode = getStatusCode(
                    lastDisconnect?.error
                );

                console.log(
                    `WhatsApp disconnected: ${userId}`,
                    statusCode
                );

                // Logged out sessions must be paired again.
                if (
                    statusCode === DisconnectReason.loggedOut
                ) {
                    record.stopped = true;

                    sessions.delete(userId);

                    await fs.rm(authFolder, {
                        recursive: true,
                        force: true
                    });

                    await notify(
                        userId,
                        '❌ WhatsApp logged out. Please use /pair to connect again.'
                    );

                    return;
                }

                // Prevent duplicate reconnection attempts.
                if (record.reconnecting) return;

                record.reconnecting = true;

                sessions.delete(userId);

                const delay =
                    statusCode === DisconnectReason.restartRequired
                        ? 1000
                        : 5000;

                console.log(
                    `Reconnecting ${userId} in ${delay}ms`
                );

                setTimeout(async () => {
                    try {
                        if (sessions.has(userId)) return;

                        await connectWhatsApp(
                            userId,
                            null,
                            true
                        );
                    } catch (error) {
                        console.error(
                            'Reconnect failed:',
                            error.message
                        );
                    }
                }, delay);
            }
        }
    );

    // ======================================
    // PAIRING CODE
    // ======================================

    if (phoneNumber && !state.creds.registered) {
        try {
            await waitForConnecting(sock);

            const code = await sock.requestPairingCode(
                phoneNumber
            );

            await bot.api.sendMessage(
                Number(userId),
                [
                    '🔐 WHATSAPP PAIRING CODE',
                    '',
                    `Your code: ${code}`,
                    '',
                    'Open WhatsApp on your phone.',
                    'Go to Linked Devices.',
                    'Choose Link with phone number instead.',
                    'Enter the code above.',
                    '',
                    'Never share this code with anyone.'
                ].join('\n')
            );

            console.log(
                `Pairing code generated for user ${userId}`
            );

        } catch (error) {
            console.error(
                'Pairing error:',
                error.message
            );

            await notify(
                userId,
                '❌ Pairing failed. Please try /pair again later.'
            );

            record.stopped = true;

            if (sessions.get(userId) === record) {
                sessions.delete(userId);
            }

            sock.end(error);
        }
    }

    return record;
}

// ==========================================
// TELEGRAM PRIVATE CHAT CHECK
// ==========================================

function privateOnly(ctx) {
    return ctx.chat?.type === 'private';
}

// ==========================================
// /START
// ==========================================

bot.command('start', async (ctx) => {
    if (!privateOnly(ctx)) {
        return ctx.reply(
            'Please use this bot in a private chat.'
        );
    }

    await ctx.reply(
        [
            '🚀 MY WA HOST',
            '',
            'Welcome to your WhatsApp hosting bot.',
            '',
            'Available commands:',
            '',
            '/pair 234XXXXXXXXXX - Pair WhatsApp',
            '/status - Connection status',
            '/logout - Disconnect WhatsApp',
            '/help - Help information',
            '',
            'Each Telegram user gets a separate session.'
        ].join('\n')
    );
});

// ==========================================
// /HELP
// ==========================================

bot.command('help', async (ctx) => {
    if (!privateOnly(ctx)) return;

    await ctx.reply(
        [
            '📖 MY WA HOST HELP',
            '',
            '/pair 234XXXXXXXXXX',
            'Connect your own WhatsApp account.',
            '',
            '/status',
            'Check your connection.',
            '',
            '/logout',
            'Disconnect your WhatsApp account.',
            '',
            'Use your country code with your phone number.',
            'Do not include +, spaces or dashes.'
        ].join('\n')
    );
});

// ==========================================
// /PAIR
// ==========================================

bot.command('pair', async (ctx) => {
    if (!privateOnly(ctx)) return;

    const userId = String(ctx.from.id);

    const phoneNumber = String(
        ctx.match || ''
    ).replace(/\D/g, '');

    if (
        phoneNumber.length < 10 ||
        phoneNumber.length > 15
    ) {
        return ctx.reply(
            '❌ Invalid phone number.\n\nExample: /pair 2348012345678'
        );
    }

    const existing = sessions.get(userId);

    if (existing?.state.creds.registered) {
        return ctx.reply(
            '⚠️ You already have a registered WhatsApp session. Use /status or /logout first.'
        );
    }

    if (existing) {
        existing.stopped = true;

        sessions.delete(userId);

        existing.sock.end(
            new Error('Starting a new pairing request')
        );
    }

    await ctx.reply(
        '⏳ Connecting to WhatsApp. Please wait...'
    );

    try {
        await connectWhatsApp(
            userId,
            phoneNumber
        );
    } catch (error) {
        console.error(
            'Pair command error:',
            error.message
        );

        await ctx.reply(
            '❌ Could not start pairing. Check the server logs and try again.'
        );
    }
});

// ==========================================
// /STATUS
// ==========================================

bot.command('status', async (ctx) => {
    if (!privateOnly(ctx)) return;

    const userId = String(ctx.from.id);

    const record = sessions.get(userId);

    if (!record) {
        return ctx.reply(
            '❌ No active WhatsApp session.\n\nUse /pair to connect.'
        );
    }

    if (record.connected) {
        return ctx.reply(
            '🟢 WhatsApp is connected successfully.'
        );
    }

    if (record.state.creds.registered) {
        return ctx.reply(
            '🟡 WhatsApp session exists. Connection is starting or reconnecting.'
        );
    }

    return ctx.reply(
        '🟡 Pairing is waiting for completion.'
    );
});

// ==========================================
// /LOGOUT
// ==========================================

bot.command('logout', async (ctx) => {
    if (!privateOnly(ctx)) return;

    const userId = String(ctx.from.id);

    const record = sessions.get(userId);

    if (!record) {
        return ctx.reply(
            'No active session found.'
        );
    }

    record.stopped = true;

    sessions.delete(userId);

    try {
        await record.sock.logout();
    } catch (error) {
        console.error(
            'Logout error:',
            error.message
        );
    }

    await fs.rm(sessionPath(userId), {
        recursive: true,
        force: true
    });

    await ctx.reply(
        '✅ Your WhatsApp session has been disconnected.'
    );
});

// ==========================================
// RESTORE SAVED SESSIONS
// ==========================================

async function restoreSessions() {
    console.log('Checking saved WhatsApp sessions...');

    const folders = await fs.readdir(
        SESSION_DIR,
        { withFileTypes: true }
    );

    for (const folder of folders) {
        if (!folder.isDirectory()) continue;

        const userId = folder.name;

        if (!/^\d+$/.test(userId)) continue;

        try {
            const { state } =
                await useMultiFileAuthState(
                    sessionPath(userId)
                );

            if (!state.creds.registered) {
                console.log(
                    `Skipping incomplete session: ${userId}`
                );

                continue;
            }

            console.log(
                `Restoring session: ${userId}`
            );

            await connectWhatsApp(
                userId,
                null,
                true
            );

        } catch (error) {
            console.error(
                `Session restore failed: ${userId}`,
                error.message
            );
        }
    }
}

// ==========================================
// HEALTH SERVER
// ==========================================

const server = http.createServer((req, res) => {
    if (req.url === '/health') {
        res.writeHead(200, {
            'Content-Type': 'application/json'
        });

        return res.end(
            JSON.stringify({
                status: 'online',
                application: 'MY WA HOST',
                telegram: 'running',
                activeSessions: sessions.size
            })
        );
    }

    res.writeHead(200, {
        'Content-Type': 'text/plain'
    });

    res.end('MY WA HOST is running.');
});

server.listen(PORT, '0.0.0.0', () => {
    console.log(
        `Health server running on port ${PORT}`
    );
});

// ==========================================
// START TELEGRAM BOT
// ==========================================

bot.catch((error) => {
    console.error(
        'Telegram error:',
        error.message
    );
});

await bot.api.setMyCommands([
    { command: 'start', description: 'Start the bot' },
    { command: 'pair', description: 'Pair WhatsApp' },
    { command: 'status', description: 'Check connection' },
    { command: 'logout', description: 'Disconnect WhatsApp' },
    { command: 'help', description: 'Show help' }
]);

console.log('Starting MY WA HOST...');

await restoreSessions();

bot.start({
    onStart: () => {
        console.log('Telegram bot is running!');
    }
});
