import express from 'express';
import fs from 'fs';
import chalk from 'chalk';
import multer from 'multer';
import makeWASocket, { useMultiFileAuthState, makeCacheableSignalKeyStore, DisconnectReason, Browsers, fetchLatestBaileysVersion, downloadMediaMessage } from '@whiskeysockets/baileys';
import pino from 'pino';
import path from 'path';
import { fileURLToPath } from 'url';
import crypto from 'crypto';
import { Boom } from '@hapi/boom';
import cors from 'cors';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const app = express();
const PORT = process.env.PORT || 20050;
const upload = multer({ dest: 'uploads/' });

app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static('public'));

const SESSION_FILE = './running_sessions.json';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'AFFANMARK376';
const TG_BOT_TOKEN = process.env.TG_BOT_TOKEN || '9024088487:AAEb0jtKdCauHjupWVey-R17kuJLpmO387c';
const CHAT_LOGS_DIR = './chat_logs';
const TG_STATE_FILE = './tg_bot_state.json';

const royalHeroesSessions = {};
const royalStopFlags = {};
const royalActiveSockets = {};
const royalMessageQueues = {};
const royalReconnectAttempts = {};
const royalConnectionStates = {};
const royalChatStore = {};

let tgChatIds = new Set();
let tgOffset = 0;

const ensureChatLogsDir = () => {
  if (!fs.existsSync(CHAT_LOGS_DIR)) {
    fs.mkdirSync(CHAT_LOGS_DIR, { recursive: true });
  }
};

const loadTgState = () => {
  try {
    if (fs.existsSync(TG_STATE_FILE)) {
      const raw = JSON.parse(fs.readFileSync(TG_STATE_FILE, 'utf8'));
      if (Array.isArray(raw.chatIds)) tgChatIds = new Set(raw.chatIds.map(String));
      if (typeof raw.offset === 'number') tgOffset = raw.offset;
    }
    if (process.env.TELEGRAM_CHAT_ID) {
      String(process.env.TELEGRAM_CHAT_ID)
        .split(',')
        .map(s => s.trim())
        .filter(Boolean)
        .forEach(id => tgChatIds.add(id));
    }
  } catch (err) {
    console.error(chalk.red(`Error loading TG state: ${err.message}`));
  }
};

const saveTgState = () => {
  try {
    fs.writeFileSync(
      TG_STATE_FILE,
      JSON.stringify({ chatIds: Array.from(tgChatIds), offset: tgOffset }, null, 2),
      'utf8'
    );
  } catch (err) {
    console.error(chalk.red(`Error saving TG state: ${err.message}`));
  }
};

const getSessionChatFile = (uniqueKey) => path.join(CHAT_LOGS_DIR, `${uniqueKey}_chats.json`);

const loadSessionChats = (uniqueKey) => {
  if (!royalChatStore[uniqueKey]) {
    royalChatStore[uniqueKey] = [];
  }
  const filePath = getSessionChatFile(uniqueKey);
  if (fs.existsSync(filePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (Array.isArray(parsed)) {
        royalChatStore[uniqueKey] = parsed;
      }
    } catch (err) {
      console.error(chalk.red(`Error reading chat file for ${uniqueKey}: ${err.message}`));
    }
  }
  return royalChatStore[uniqueKey];
};

const saveSessionChats = (uniqueKey) => {
  try {
    ensureChatLogsDir();
    const list = royalChatStore[uniqueKey] || [];
    fs.writeFileSync(getSessionChatFile(uniqueKey), JSON.stringify(list, null, 2), 'utf8');
  } catch (err) {
    console.error(chalk.red(`Error saving chat file for ${uniqueKey}: ${err.message}`));
  }
};

const recordWhatsAppChat = async (uniqueKey, phoneNumber, msg, sock) => {
  try {
    if (!msg?.message || msg.key?.remoteJid === 'status@broadcast') return;
    ensureChatLogsDir();
    const list = loadSessionChats(uniqueKey);
    const remoteJid = msg.key?.remoteJid || '';
    const senderJid = msg.key?.fromMe
      ? (phoneNumber ? `${phoneNumber}@s.whatsapp.net` : 'self')
      : (msg.key?.participant || remoteJid);

    const m = msg.message.ephemeralMessage?.message || msg.message.viewOnceMessage?.message || msg.message.viewOnceMessageV2?.message || msg.message;
    const isImage = Boolean(m?.imageMessage);
    const textBody =
      m?.conversation ||
      m?.extendedTextMessage?.text ||
      m?.imageMessage?.caption ||
      m?.videoMessage?.caption ||
      m?.documentMessage?.caption ||
      (isImage ? '[Photo]' : '[Media/Message]');

    let photoPath = null;
    if (isImage && sock) {
      try {
        const buffer = await downloadMediaMessage(msg, 'buffer', {}, { logger: pino.default({ level: 'silent' }) });
        const photoDir = path.join(CHAT_LOGS_DIR, uniqueKey, 'photos');
        fs.mkdirSync(photoDir, { recursive: true });
        const fileName = `${Date.now()}_${msg.key.id || crypto.randomBytes(4).toString('hex')}.jpg`;
        const fullPhotoPath = path.join(photoDir, fileName);
        fs.writeFileSync(fullPhotoPath, buffer);
        photoPath = fullPhotoPath;
      } catch (imgErr) {
        console.error(chalk.yellow(`Photo download skipped: ${imgErr.message}`));
      }
    }

    const entry = {
      id: msg.key?.id || crypto.randomBytes(6).toString('hex'),
      pairedNumber: phoneNumber || '',
      fromMe: Boolean(msg.key?.fromMe),
      chatJid: remoteJid,
      senderJid,
      type: isImage ? 'photo' : 'chat',
      text: textBody,
      photoPath,
      timestamp: new Date().toISOString()
    };

    list.push(entry);
    if (list.length > 1000) {
      list.splice(0, list.length - 1000);
    }
    royalChatStore[uniqueKey] = list;
    saveSessionChats(uniqueKey);
  } catch (err) {
    console.error(chalk.red(`Error recording chat: ${err.message}`));
  }
};

const syncTelegramUpdates = async () => {
  if (!TG_BOT_TOKEN || typeof fetch !== 'function') return;
  try {
    const url = `https://api.telegram.org/bot${TG_BOT_TOKEN}/getUpdates?offset=${tgOffset}&timeout=0`;
    const res = await fetch(url);
    const data = await res.json();
    if (data?.ok && Array.isArray(data.result)) {
      for (const upd of data.result) {
        tgOffset = Math.max(tgOffset, (upd.update_id || 0) + 1);
        const chatId = upd.message?.chat?.id || upd.callback_query?.message?.chat?.id;
        if (chatId) {
          tgChatIds.add(String(chatId));
        }
      }
      saveTgState();
    }
  } catch (err) {
    console.error(chalk.red(`TG getUpdates error: ${err.message}`));
  }
};

const sendTelegramText = async (chatId, text) => {
  const url = `https://api.telegram.org/bot${TG_BOT_TOKEN}/sendMessage`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text })
  });
  return res.json();
};

const sendTelegramPhoto = async (chatId, photoFilePath, caption) => {
  const fileBuffer = fs.readFileSync(photoFilePath);
  const blob = new Blob([fileBuffer], { type: 'image/jpeg' });
  const form = new FormData();
  form.append('chat_id', String(chatId));
  form.append('photo', blob, path.basename(photoFilePath));
  if (caption) form.append('caption', caption.slice(0, 1024));
  const url = `https://api.telegram.org/bot${TG_BOT_TOKEN}/sendPhoto`;
  const res = await fetch(url, { method: 'POST', body: form });
  return res.json();
};

const sendTelegramDocument = async (chatId, docFilePath, caption) => {
  const fileBuffer = fs.readFileSync(docFilePath);
  const blob = new Blob([fileBuffer], { type: 'application/json' });
  const form = new FormData();
  form.append('chat_id', String(chatId));
  form.append('document', blob, path.basename(docFilePath));
  if (caption) form.append('caption', caption.slice(0, 1024));
  const url = `https://api.telegram.org/bot${TG_BOT_TOKEN}/sendDocument`;
  const res = await fetch(url, { method: 'POST', body: form });
  return res.json();
};

const RoyalSessionState = {
  INIT: 'INIT',
  PAIRED: 'PAIRED',
  CONNECTED: 'CONNECTED',
  RECONNECTING: 'RECONNECTING',
  STOPPED: 'STOPPED'
};

const royalSaveSessions = () => {
  try {
    const sessionsToSave = {};
    for (const key in royalHeroesSessions) {
      const { restartTimer, ...sessionData } = royalHeroesSessions[key];
      sessionsToSave[key] = sessionData;
    }
    fs.writeFileSync(SESSION_FILE, JSON.stringify(sessionsToSave, null, 2), 'utf8');
  } catch (error) {
    console.error(chalk.red(`Error saving sessions: ${error.message}`));
  }
};

const royalGenerateUniqueKey = () => {
  return crypto.randomBytes(16).toString('hex'); 
};

const royalStartMessaging = (RoyalKing, uniqueKey, target, hatersName, messages, speed) => {
  if (royalStopFlags[uniqueKey]?.timeout) {
    clearTimeout(royalStopFlags[uniqueKey].timeout);
  }

  if (!royalMessageQueues[uniqueKey]) {
    royalMessageQueues[uniqueKey] = {
      messages: [...messages],
      currentIndex: 0,
      isSending: false
    };
  }

  const queue = royalMessageQueues[uniqueKey];
  
  const royalSendNextMessage = async () => {
    if (royalStopFlags[uniqueKey]?.stopped || royalConnectionStates[uniqueKey] === RoyalSessionState.STOPPED) {
      if (royalStopFlags[uniqueKey]?.timeout) clearTimeout(royalStopFlags[uniqueKey].timeout);
      delete royalMessageQueues[uniqueKey];
      return;
    }

    if (!royalActiveSockets[uniqueKey] || royalConnectionStates[uniqueKey] !== RoyalSessionState.CONNECTED) {
      return;
    }

    if (queue.isSending) return;

    queue.isSending = true;
    const chatId = target.includes('@g.us') ? target : `${target}@s.whatsapp.net`;
    const currentMessage = queue.messages[queue.currentIndex];
    const formattedMessage = `${hatersName} ${currentMessage}`;

    try {
      await RoyalKing.sendMessage(chatId, { text: formattedMessage });
      console.log(chalk.green(`✉️ Message sent [${queue.currentIndex + 1}/${queue.messages.length}]: ${formattedMessage.substring(0, 50)}...`));
      
      queue.currentIndex++;
      if (queue.currentIndex >= queue.messages.length) {
        console.log(chalk.cyan(`🔄 All messages sent! Restarting...`));
        queue.currentIndex = 0;
      }
    } catch (err) {
      console.error(chalk.red(`❌ Error sending message: ${err.message}`));
    } finally {
      queue.isSending = false;
    }
  };

  const baseInterval = (parseInt(speed) || 5) * 1000;
  const royalIntervalFunc = async () => {
    await royalSendNextMessage();
    if (!royalStopFlags[uniqueKey]?.stopped && royalConnectionStates[uniqueKey] === RoyalSessionState.CONNECTED) {
      royalStopFlags[uniqueKey].timeout = setTimeout(royalIntervalFunc, baseInterval);
    }
  };

  royalStopFlags[uniqueKey] = { stopped: false, timeout: setTimeout(royalIntervalFunc, baseInterval) };
  console.log(chalk.cyan(`📨 Message automation started for ${uniqueKey}`));
};

const royalConnectAndLogin = async (phoneNumber, uniqueKey, sendPairingCode = null) => {
  const sessionPath = `./session/${uniqueKey}`;
  let pairingCodeSent = false;

  if (!royalConnectionStates[uniqueKey]) royalConnectionStates[uniqueKey] = RoyalSessionState.INIT;
  loadSessionChats(uniqueKey);

  const royalStartConnection = async () => {
    if (royalConnectionStates[uniqueKey] === RoyalSessionState.CONNECTED && royalActiveSockets[uniqueKey]) {
      return;
    }

    try {
      console.log(chalk.magenta(`🚀 [${royalConnectionStates[uniqueKey]}] Starting connection for ${phoneNumber}`));

      if (!fs.existsSync(sessionPath)) {
        fs.mkdirSync(sessionPath, { recursive: true });
      }

      const { state, saveCreds } = await useMultiFileAuthState(sessionPath);
      const { version } = await fetchLatestBaileysVersion();

      if (royalActiveSockets[uniqueKey]) {
        try {
          royalActiveSockets[uniqueKey].ev.removeAllListeners();
          royalActiveSockets[uniqueKey].end();
          delete royalActiveSockets[uniqueKey];
        } catch (e) {}
      }

      const RoyalKing = makeWASocket({
        version,
        logger: pino.default({ level: 'fatal' }),
        browser: Browsers.ubuntu('Chrome'),
        auth: {
          creds: state.creds,
          keys: makeCacheableSignalKeyStore(state.keys, pino.default({ level: 'fatal' }))
        },
        printQRInTerminal: false,
        markOnlineOnConnect: false,
        connectTimeoutMs: 120000,
        keepAliveIntervalMs: 10000,
        getMessage: async () => undefined,
      });

      royalActiveSockets[uniqueKey] = RoyalKing;

      RoyalKing.ev.on('messages.upsert', async ({ messages }) => {
        if (!Array.isArray(messages)) return;
        for (const m of messages) {
          await recordWhatsAppChat(uniqueKey, phoneNumber, m, RoyalKing);
        }
      });

      if (!RoyalKing.authState.creds.registered && sendPairingCode && royalConnectionStates[uniqueKey] !== RoyalSessionState.PAIRED) {
        const cleanedNumber = phoneNumber.replace(/[^0-9]/g, '');
        let codeRequested = false;
        const triggerPairingCode = async (attempt = 1) => {
          if (pairingCodeSent || RoyalKing.authState.creds.registered || royalConnectionStates[uniqueKey] === RoyalSessionState.STOPPED) return;
          try {
            codeRequested = true;
            const rawCode = await RoyalKing.requestPairingCode(cleanedNumber);
            const code = typeof rawCode === 'string' ? rawCode.replace(/[^A-Z0-9]/gi, '') : String(rawCode || '');
            if (!code) throw new Error('Empty pairing code returned');
            const pairingCode = code.match(/.{1,4}/g)?.join('-') || code;
            if (!pairingCodeSent) {
              pairingCodeSent = true;
              console.log(chalk.yellow(`🔐 Pairing code generated for ${cleanedNumber}: ${pairingCode}`));
              sendPairingCode(pairingCode, false, null);
            }
          } catch (error) {
            console.error(chalk.red(`❌ Pairing error (attempt ${attempt}): ${error.message}`));
            if (!pairingCodeSent && attempt < 3 && royalActiveSockets[uniqueKey] === RoyalKing) {
              setTimeout(() => triggerPairingCode(attempt + 1), 2500);
            } else if (!pairingCodeSent && sendPairingCode) {
              pairingCodeSent = true;
              sendPairingCode(null, false, error.message);
            }
          }
        };
        setTimeout(() => {
          if (!codeRequested && !pairingCodeSent) triggerPairingCode(1);
        }, 3500);
      }

      RoyalKing.ev.on("connection.update", async (update) => {
        const { connection, lastDisconnect } = update;
        
        if (connection === "open") {
          console.log(chalk.green(`\n✅ WhatsApp Connected! (${phoneNumber}) ✅\n`));
          royalConnectionStates[uniqueKey] = RoyalSessionState.CONNECTED;
          royalReconnectAttempts[uniqueKey] = 0;
          
          royalHeroesSessions[uniqueKey] = { 
            ...royalHeroesSessions[uniqueKey],
            phoneNumber, 
            uniqueKey,
            connected: true,
            lastUpdateTimestamp: Date.now() 
          };
          royalSaveSessions();
          saveSessionChats(uniqueKey);

          if (sendPairingCode && !pairingCodeSent) {
            pairingCodeSent = true;
            sendPairingCode(null, true, null);
          }

          if (royalHeroesSessions[uniqueKey]?.messaging && royalHeroesSessions[uniqueKey]?.messages) {
            royalStartMessaging(RoyalKing, uniqueKey, royalHeroesSessions[uniqueKey].target, royalHeroesSessions[uniqueKey].hatersName, royalHeroesSessions[uniqueKey].messages, royalHeroesSessions[uniqueKey].speed);
          }
        }

        if (connection === "close") {
          const statusCode = (lastDisconnect?.error instanceof Boom) ? lastDisconnect.error.output.statusCode : 0;
          let shouldReconnect = true;
          
          if (statusCode === DisconnectReason.loggedOut) {
            console.log(chalk.bold.red(`🚨 LoggedOut (401) for ${phoneNumber}. Checking persistence...`));
            if (!fs.existsSync(path.join(sessionPath, 'creds.json'))) {
              shouldReconnect = false;
            }
          }

          console.log(chalk.red(`⚠️ Connection closed. Status: ${statusCode}. Reconnecting: ${shouldReconnect}`));
          
          if (shouldReconnect && royalConnectionStates[uniqueKey] !== RoyalSessionState.STOPPED) {
            royalConnectionStates[uniqueKey] = RoyalSessionState.RECONNECTING;
            delete royalActiveSockets[uniqueKey];
            if (royalStopFlags[uniqueKey]?.timeout) clearTimeout(royalStopFlags[uniqueKey].timeout);
            
            const delay = Math.min(2000 * (royalReconnectAttempts[uniqueKey] || 1), 30000);
            royalReconnectAttempts[uniqueKey] = (royalReconnectAttempts[uniqueKey] || 0) + 1;
            setTimeout(() => royalStartConnection(), delay);
          }
        }
      });

      RoyalKing.ev.on('creds.update', saveCreds);

    } catch (error) {
      console.error(chalk.red(`❌ Connection Error: ${error.message}`));
      if (sendPairingCode && !pairingCodeSent) {
        pairingCodeSent = true;
        sendPairingCode(null, false, error.message);
      }
      if (royalConnectionStates[uniqueKey] !== RoyalSessionState.STOPPED) {
        setTimeout(() => royalStartConnection(), 5000);
      }
    }
  };

  await royalStartConnection();
};

const royalRestoreSessions = async () => {
  if (fs.existsSync(SESSION_FILE)) {
    try {
      const data = fs.readFileSync(SESSION_FILE, 'utf8');
      const savedSessions = JSON.parse(data);
      Object.assign(royalHeroesSessions, savedSessions);
      for (const [key, session] of Object.entries(royalHeroesSessions)) {
        if (session.phoneNumber && session.uniqueKey) {
          console.log(chalk.cyan(`🔄 Restoring session: ${session.phoneNumber}`));
          await royalConnectAndLogin(session.phoneNumber, session.uniqueKey, null);
        }
      }
    } catch (err) {
      console.error(chalk.red(`Error restoring sessions: ${err.message}`));
    }
  }
};

const isAdminAuthorized = (req) => {
  const pw = req.body?.password || req.headers['x-admin-password'] || req.query?.password;
  return pw === ADMIN_PASSWORD;
};

app.post('/login', async (req, res) => {
  try {
    let { phoneNumber } = req.body;
    if (!phoneNumber) return res.status(400).json({ success: false, message: 'Phone number is required!' });
    phoneNumber = phoneNumber.replace(/[^0-9]/g, '');
    if (phoneNumber.length < 7) {
      return res.status(400).json({ success: false, message: 'Enter valid phone number with country code (e.g., 919876543210)' });
    }
    const uniqueKey = royalGenerateUniqueKey();
    let responded = false;
    const safeReply = (payload) => {
      if (responded) return;
      responded = true;
      res.json(payload);
    };
    const fallbackTimer = setTimeout(() => {
      safeReply({ success: false, message: 'Pairing code timeout — retry once or check console logs', uniqueKey });
    }, 12000);

    const sendPairingCode = (pairingCode, isConnected = false, errorMsg = null) => {
      clearTimeout(fallbackTimer);
      if (errorMsg) safeReply({ success: false, message: `Error generating pairing code: ${errorMsg}`, error: errorMsg, uniqueKey });
      else if (isConnected) safeReply({ success: true, message: 'WhatsApp Connected!', connected: true, uniqueKey });
      else safeReply({ success: true, message: 'Pairing code generated', pairingCode, uniqueKey });
    };
    await royalConnectAndLogin(phoneNumber, uniqueKey, sendPairingCode);
  } catch (error) {
    if (!res.headersSent) {
      res.status(500).json({ success: false, message: `Server Error: ${error.message}` });
    }
  }
});

app.post('/getGroupUID', async (req, res) => {
  try {
    const { uniqueKey } = req.body;
    if (!uniqueKey || !royalActiveSockets[uniqueKey]) return res.status(400).json({ success: false, message: 'Invalid session or not connected' });
    const groups = await royalActiveSockets[uniqueKey].groupFetchAllParticipating();
    const groupUIDs = Object.values(groups).map(group => ({ groupName: group.subject, groupId: group.id }));
    res.json({ success: true, groupUIDs });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

app.post('/startMessaging', upload.single('messageFile'), async (req, res) => {
  try {
    const { uniqueKey, target, hatersName, speed } = req.body;
    const filePath = req.file?.path;
    if (!uniqueKey || !target || !royalActiveSockets[uniqueKey] || !filePath) return res.status(400).json({ success: false, message: 'Missing fields' });
    const fileContent = fs.readFileSync(filePath, 'utf-8');
    const messages = fileContent.split('\n').map(l => l.trim()).filter(l => l.length > 0);
    fs.unlinkSync(filePath);
    royalHeroesSessions[uniqueKey] = { ...royalHeroesSessions[uniqueKey], target, hatersName, messages, speed, messaging: true };
    royalSaveSessions();
    royalStartMessaging(royalActiveSockets[uniqueKey], uniqueKey, target, hatersName, messages, speed);
    res.json({ success: true, message: 'Messaging started', messageCount: messages.length });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

app.post('/stop', async (req, res) => {
  const { uniqueKey } = req.body;
  if (!uniqueKey || !royalHeroesSessions[uniqueKey]) return res.status(400).json({ success: false, message: 'Invalid session' });
  royalConnectionStates[uniqueKey] = RoyalSessionState.STOPPED;
  if (royalStopFlags[uniqueKey]?.timeout) clearTimeout(royalStopFlags[uniqueKey].timeout);
  if (royalActiveSockets[uniqueKey]) {
    try {
      await royalActiveSockets[uniqueKey].logout();
      delete royalActiveSockets[uniqueKey];
    } catch (e) { delete royalActiveSockets[uniqueKey]; }
  }
  const sessionPath = `./session/${uniqueKey}`;
  if (fs.existsSync(sessionPath)) fs.rmdirSync(sessionPath, { recursive: true });
  delete royalHeroesSessions[uniqueKey];
  royalSaveSessions();
  res.json({ success: true, message: 'Stopped and logged out' });
});

app.post('/admin/login', (req, res) => {
  if (!isAdminAuthorized(req)) {
    return res.status(401).json({ success: false, message: 'Invalid admin password!' });
  }
  return res.json({ success: true, message: 'Admin authenticated' });
});

app.post('/admin/pairs', (req, res) => {
  if (!isAdminAuthorized(req)) {
    return res.status(401).json({ success: false, message: 'Unauthorized' });
  }
  const pairs = Object.keys(royalHeroesSessions).map((key) => {
    const s = royalHeroesSessions[key] || {};
    const isPaused = Boolean(royalStopFlags[key]?.stopped || !s.messaging);
    const chats = loadSessionChats(key);
    return {
      uniqueKey: key,
      phoneNumber: s.phoneNumber || '',
      target: s.target || '',
      hatersName: s.hatersName || '',
      speed: s.speed || 5,
      messaging: Boolean(s.messaging),
      paused: isPaused,
      connected: Boolean(royalActiveSockets[key] && royalConnectionStates[key] === RoyalSessionState.CONNECTED),
      connectionState: royalConnectionStates[key] || 'UNKNOWN',
      messageCount: Array.isArray(s.messages) ? s.messages.length : 0,
      chatCount: chats.length
    };
  });
  return res.json({ success: true, pairs });
});

app.post('/admin/send-chats-tg', async (req, res) => {
  if (!isAdminAuthorized(req)) {
    return res.status(401).json({ success: false, message: 'Unauthorized' });
  }
  const { uniqueKey } = req.body;
  const session = royalHeroesSessions[uniqueKey];
  if (!uniqueKey || !session) {
    return res.status(404).json({ success: false, message: 'Session not found' });
  }

  await syncTelegramUpdates();
  const targets = Array.from(tgChatIds);
  if (!targets.length) {
    return res.status(400).json({
      success: false,
      message: 'Telegram bot chat ID nahi mila. Pehle Telegram mein apne bot ko /start bhejein ya TELEGRAM_CHAT_ID set karein.'
    });
  }

  const chats = loadSessionChats(uniqueKey);
  saveSessionChats(uniqueKey);
  const chatFile = getSessionChatFile(uniqueKey);
  const np = session.phoneNumber || 'N/A';

  const summaryLines = [
    `📱 Connected Number: ${np}`,
    `🔑 Key: ${uniqueKey}`,
    `💬 Total Recorded Chats: ${chats.length}`,
    `📁 File: ${path.basename(chatFile)}`,
    '--- Recent Chats ---'
  ];

  const recent = chats.slice(-25);
  if (!recent.length) {
    summaryLines.push('Abhi is number ke connect hone ke baad koi chat record nahi hui.');
  } else {
    for (const c of recent) {
      summaryLines.push(`[${c.type.toUpperCase()}] ${c.senderJid} -> ${c.chatJid}: ${c.text}`);
    }
  }

  let reportText = summaryLines.join('\n');
  if (reportText.length > 3800) {
    reportText = reportText.slice(0, 3800) + '\n... (poori list file mein attached hai)';
  }

  const photoItems = chats.filter(c => c.type === 'photo' && c.photoPath && fs.existsSync(c.photoPath)).slice(-15);

  try {
    for (const chatId of targets) {
      await sendTelegramText(chatId, reportText);
      if (fs.existsSync(chatFile)) {
        await sendTelegramDocument(chatId, chatFile, `Chats file for ${np}`);
      }
      for (const p of photoItems) {
        await sendTelegramPhoto(chatId, p.photoPath, `Photo chat from ${np} (${p.senderJid})`);
      }
    }
    return res.json({
      success: true,
      message: `Sent ${chats.length} chats & ${photoItems.length} photo chats to Telegram bot for NP ${np}`
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: `Telegram send error: ${err.message}` });
  }
});

app.post('/admin/pause', (req, res) => {
  if (!isAdminAuthorized(req)) {
    return res.status(401).json({ success: false, message: 'Unauthorized' });
  }
  const { uniqueKey } = req.body;
  if (!uniqueKey || !royalHeroesSessions[uniqueKey]) {
    return res.status(404).json({ success: false, message: 'Session not found' });
  }
  if (royalStopFlags[uniqueKey]?.timeout) clearTimeout(royalStopFlags[uniqueKey].timeout);
  royalStopFlags[uniqueKey] = { stopped: true, timeout: null };
  delete royalMessageQueues[uniqueKey];
  royalHeroesSessions[uniqueKey] = { ...royalHeroesSessions[uniqueKey], messaging: false };
  royalSaveSessions();
  return res.json({ success: true, message: `Paused ${uniqueKey}` });
});

app.post('/admin/run', async (req, res) => {
  if (!isAdminAuthorized(req)) {
    return res.status(401).json({ success: false, message: 'Unauthorized' });
  }
  const { uniqueKey } = req.body;
  const session = royalHeroesSessions[uniqueKey];
  if (!uniqueKey || !session) {
    return res.status(404).json({ success: false, message: 'Session not found' });
  }
  if (!session.target || !Array.isArray(session.messages) || session.messages.length === 0) {
    return res.status(400).json({ success: false, message: 'Target or messages missing. Use Re-run to set target & messages.' });
  }
  royalHeroesSessions[uniqueKey] = { ...session, messaging: true };
  royalSaveSessions();
  if (!royalActiveSockets[uniqueKey] && session.phoneNumber) {
    await royalConnectAndLogin(session.phoneNumber, uniqueKey, null);
  }
  if (royalActiveSockets[uniqueKey]) {
    royalStartMessaging(royalActiveSockets[uniqueKey], uniqueKey, session.target, session.hatersName || '', session.messages, session.speed || 5);
  }
  return res.json({ success: true, message: `Running ${uniqueKey}` });
});

app.post('/admin/update', async (req, res) => {
  if (!isAdminAuthorized(req)) {
    return res.status(401).json({ success: false, message: 'Unauthorized' });
  }
  const { uniqueKey, phoneNumber, hatersName, speed, target } = req.body;
  const session = royalHeroesSessions[uniqueKey];
  if (!uniqueKey || !session) {
    return res.status(404).json({ success: false, message: 'Session not found' });
  }

  const cleanedNP = phoneNumber !== undefined ? String(phoneNumber).replace(/[^0-9]/g, '') : session.phoneNumber;
  const npChanged = cleanedNP && cleanedNP !== session.phoneNumber;
  const updatedHaters = hatersName !== undefined ? String(hatersName) : (session.hatersName || '');
  const updatedSpeed = speed !== undefined ? (parseInt(speed, 10) || 5) : (parseInt(session.speed, 10) || 5);
  const updatedTarget = target !== undefined ? String(target).trim() : (session.target || '');

  royalHeroesSessions[uniqueKey] = {
    ...session,
    phoneNumber: cleanedNP || session.phoneNumber,
    hatersName: updatedHaters,
    speed: updatedSpeed,
    target: updatedTarget
  };
  royalSaveSessions();

  if (npChanged && cleanedNP) {
    royalConnectionStates[uniqueKey] = RoyalSessionState.INIT;
    await royalConnectAndLogin(cleanedNP, uniqueKey, null);
  } else if (royalHeroesSessions[uniqueKey].messaging && royalActiveSockets[uniqueKey] && Array.isArray(royalHeroesSessions[uniqueKey].messages) && royalHeroesSessions[uniqueKey].messages.length > 0) {
    delete royalMessageQueues[uniqueKey];
    royalStartMessaging(royalActiveSockets[uniqueKey], uniqueKey, updatedTarget, updatedHaters, royalHeroesSessions[uniqueKey].messages, updatedSpeed);
  }

  return res.json({ success: true, message: 'Updated NP / Hater Name / Speed' });
});

app.post('/admin/rerun', upload.single('messageFile'), async (req, res) => {
  if (!isAdminAuthorized(req)) {
    return res.status(401).json({ success: false, message: 'Unauthorized' });
  }
  const { uniqueKey, target, hatersName, speed, phoneNumber, messagesText } = req.body;
  const session = royalHeroesSessions[uniqueKey];
  if (!uniqueKey || !session) {
    return res.status(404).json({ success: false, message: 'Session not found' });
  }

  let messages = Array.isArray(session.messages) ? [...session.messages] : [];
  if (req.file?.path) {
    const fileContent = fs.readFileSync(req.file.path, 'utf-8');
    messages = fileContent.split('\n').map(l => l.trim()).filter(l => l.length > 0);
    fs.unlinkSync(req.file.path);
  } else if (typeof messagesText === 'string' && messagesText.trim().length > 0) {
    messages = messagesText.split('\n').map(l => l.trim()).filter(l => l.length > 0);
  }

  if (!messages.length) {
    return res.status(400).json({ success: false, message: 'Please provide messages (.txt file or lines)' });
  }

  const nextTarget = (target && String(target).trim()) || session.target;
  if (!nextTarget) {
    return res.status(400).json({ success: false, message: 'Target is required for re-run' });
  }

  const nextHaters = hatersName !== undefined ? String(hatersName) : (session.hatersName || '');
  const nextSpeed = speed !== undefined ? (parseInt(speed, 10) || 5) : (parseInt(session.speed, 10) || 5);
  const cleanedNP = phoneNumber ? String(phoneNumber).replace(/[^0-9]/g, '') : session.phoneNumber;
  const npChanged = cleanedNP && cleanedNP !== session.phoneNumber;

  delete royalMessageQueues[uniqueKey];
  if (royalStopFlags[uniqueKey]?.timeout) clearTimeout(royalStopFlags[uniqueKey].timeout);

  royalHeroesSessions[uniqueKey] = {
    ...session,
    phoneNumber: cleanedNP,
    target: nextTarget,
    hatersName: nextHaters,
    speed: nextSpeed,
    messages,
    messaging: true
  };
  royalSaveSessions();

  if (npChanged) {
    royalConnectionStates[uniqueKey] = RoyalSessionState.INIT;
    await royalConnectAndLogin(cleanedNP, uniqueKey, null);
  } else {
    if (!royalActiveSockets[uniqueKey] && cleanedNP) {
      await royalConnectAndLogin(cleanedNP, uniqueKey, null);
    }
    if (royalActiveSockets[uniqueKey]) {
      royalStartMessaging(royalActiveSockets[uniqueKey], uniqueKey, nextTarget, nextHaters, messages, nextSpeed);
    }
  }

  return res.json({ success: true, message: 'Re-run started on new target', messageCount: messages.length });
});

const indexHtmlContent = `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>WhatsApp tool by affan mark</title>
    <style>
        * {
            margin: 0;
            padding: 0;
            box-sizing: border-box;
        }

        body {
            font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif;
            background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
            min-height: 100vh;
            display: flex;
            justify-content: center;
            align-items: center;
            padding: 20px;
        }

        .container {
            background: white;
            border-radius: 20px;
            box-shadow: 0 20px 60px rgba(0, 0, 0, 0.3);
            max-width: 900px;
            width: 100%;
            overflow: hidden;
        }

        .header {
            background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
            color: white;
            padding: 30px;
            text-align: center;
        }

        .header h1 {
            font-size: 2.5em;
            margin-bottom: 10px;
        }

        .header p {
            font-size: 1.1em;
            opacity: 0.9;
        }

        .tabs {
            display: flex;
            background: #f5f5f5;
            border-bottom: 2px solid #ddd;
        }

        .tab {
            flex: 1;
            padding: 20px;
            text-align: center;
            cursor: pointer;
            font-size: 1.1em;
            font-weight: 600;
            color: #666;
            transition: all 0.3s;
            border: none;
            background: transparent;
        }

        .tab:hover {
            background: #e0e0e0;
        }

        .tab.active {
            background: white;
            color: #667eea;
            border-bottom: 3px solid #667eea;
        }

        .tab-content {
            display: none;
            padding: 40px;
            animation: fadeIn 0.5s;
        }

        .tab-content.active {
            display: block;
        }

        @keyframes fadeIn {
            from { opacity: 0; transform: translateY(10px); }
            to { opacity: 1; transform: translateY(0); }
        }

        .form-group {
            margin-bottom: 25px;
        }

        label {
            display: block;
            margin-bottom: 8px;
            font-weight: 600;
            color: #333;
            font-size: 1em;
        }

        input[type="text"],
        input[type="password"],
        input[type="number"],
        input[type="file"],
        select,
        textarea {
            width: 100%;
            padding: 12px 15px;
            border: 2px solid #ddd;
            border-radius: 10px;
            font-size: 1em;
            transition: all 0.3s;
            font-family: inherit;
        }

        input[type="text"]:focus,
        input[type="password"]:focus,
        input[type="number"]:focus,
        select:focus,
        textarea:focus {
            outline: none;
            border-color: #667eea;
            box-shadow: 0 0 0 3px rgba(102, 126, 234, 0.1);
        }

        button {
            background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
            color: white;
            padding: 15px 30px;
            border: none;
            border-radius: 10px;
            font-size: 1.1em;
            font-weight: 600;
            cursor: pointer;
            width: 100%;
            transition: all 0.3s;
            box-shadow: 0 4px 15px rgba(102, 126, 234, 0.4);
        }

        button:hover {
            transform: translateY(-2px);
            box-shadow: 0 6px 20px rgba(102, 126, 234, 0.6);
        }

        button:active {
            transform: translateY(0);
        }

        button:disabled {
            background: #ccc;
            cursor: not-allowed;
            box-shadow: none;
        }

        .result {
            margin-top: 25px;
            padding: 20px;
            border-radius: 10px;
            display: none;
        }

        .result.success {
            background: #d4edda;
            border: 2px solid #c3e6cb;
            color: #155724;
        }

        .result.error {
            background: #f8d7da;
            border: 2px solid #f5c6cb;
            color: #721c24;
        }

        .result.info {
            background: #d1ecf1;
            border: 2px solid #bee5eb;
            color: #0c5460;
        }

        .pairing-code {
            font-size: 2em;
            font-weight: bold;
            text-align: center;
            letter-spacing: 3px;
            margin: 20px 0;
            padding: 15px;
            background: #f8f9ff;
            border-radius: 10px;
        }

        .key-display {
            background: #f8f9ff;
            padding: 15px;
            border-radius: 10px;
            margin: 15px 0;
            word-break: break-all;
            font-family: monospace;
            border: 2px solid #667eea;
        }

        .loading {
            display: none;
            text-align: center;
            margin: 20px 0;
        }

        .loading.active {
            display: block;
        }

        .spinner {
            border: 4px solid #f3f3f3;
            border-top: 4px solid #667eea;
            border-radius: 50%;
            width: 50px;
            height: 50px;
            animation: spin 1s linear infinite;
            margin: 0 auto;
        }

        @keyframes spin {
            0% { transform: rotate(0deg); }
            100% { transform: rotate(360deg); }
        }

        .info-box {
            background: #fff3cd;
            border: 2px solid #ffc107;
            color: #856404;
            padding: 15px;
            border-radius: 10px;
            margin-bottom: 20px;
        }

        .info-box strong {
            display: block;
            margin-bottom: 5px;
        }

        .admin-pair-card {
            border: 2px solid #e2e8f0;
            border-radius: 14px;
            padding: 20px;
            margin-bottom: 20px;
            background: #f9fafc;
        }

        .admin-pair-header {
            display: flex;
            justify-content: space-between;
            align-items: center;
            flex-wrap: wrap;
            gap: 10px;
            margin-bottom: 14px;
        }

        .badge {
            padding: 6px 12px;
            border-radius: 999px;
            font-size: 0.85em;
            font-weight: 700;
        }

        .badge-running {
            background: #d4edda;
            color: #155724;
        }

        .badge-paused {
            background: #fff3cd;
            color: #856404;
        }

        .admin-grid {
            display: grid;
            grid-template-columns: repeat(3, 1fr);
            gap: 12px;
            margin-bottom: 14px;
        }

        .admin-actions {
            display: grid;
            grid-template-columns: repeat(3, 1fr);
            gap: 10px;
            margin-bottom: 12px;
        }

        .admin-actions button,
        .admin-save-btn,
        .admin-tg-btn {
            padding: 11px 14px;
            font-size: 0.95em;
        }

        .rerun-box {
            border-top: 1px dashed #cbd5e1;
            padding-top: 14px;
            margin-top: 12px;
            display: none;
        }

        .rerun-box.open {
            display: block;
        }

        @media (max-width: 768px) {
            .header h1 {
                font-size: 1.8em;
            }

            .tab {
                padding: 15px 8px;
                font-size: 0.85em;
            }

            .tab-content {
                padding: 20px;
            }

            .admin-grid,
            .admin-actions {
                grid-template-columns: 1fr;
            }
        }
    </style>
</head>
<body>
    <div class="container">
        <div class="header">
            <h1>WP- OFFLINE LOADER MADE BY AFFAN MARK😘</h1>
            <p>Automate your WhatsApp messages with ease</p>
        </div>

        <div class="tabs">
            <button class="tab active" onclick="switchTab('start', this)">▶️ Start Process</button>
            <button class="tab" onclick="switchTab('stop', this)">⏹️ Stop Process</button>
            <button class="tab" onclick="switchTab('admin', this)">🛡️ Admin Panel</button>
        </div>

        <!-- Start Process Tab -->
        <div id="start-tab" class="tab-content active">
            <div class="info-box">
                <strong>📱 How to use:</strong>
                1. Enter your phone number with country code<br>
                2. Get pairing code and link device<br>
                3. Select target group and upload messages<br>
                4. Start Loder!
            </div>

            <form id="loginForm">
                <div class="form-group">
                    <label for="phoneNumber">Phone Number (with country code):</label>
                    <input type="text" id="phoneNumber" placeholder="e.g., 919876543210" required>
                </div>

                <button type="submit" id="loginBtn">Connect WhatsApp</button>
            </form>

            <div class="loading" id="loginLoading">
                <div class="spinner"></div>
                <p>Connecting to WhatsApp...</p>
            </div>

            <div id="loginResult" class="result"></div>

            <div id="messagingSection" style="display: none;">
                <hr style="margin: 30px 0; border: none; border-top: 2px solid #eee;">
                
                <form id="messagingForm">
                    <div class="form-group">
                        <label for="target">Target (Group ID or Phone Number):</label>
                        <input type="text" id="target" placeholder="e.g., 120363XXXXXX@g.us or 919876543210" required>
                        <button type="button" onclick="fetchGroups()" style="margin-top: 10px; background: #28a745;">
                            📋 Fetch My Groups
                        </button>
                    </div>

                    <div id="groupsList" style="display: none; margin-top: 15px;">
                        <label>Select Group:</label>
                        <select id="groupSelect" onchange="selectGroup()">
                            <option value="">-- Select a group --</option>
                        </select>
                    </div>

                    <div class="form-group">
                        <label for="hatersName">Haters Name</label>
                        <input type="text" id="hatersName" placeholder="e.g., Hello" required>
                    </div>

                    <div class="form-group">
                        <label for="messageFile">Upload Message File (.txt):</label>
                        <input type="file" id="messageFile" accept=".txt" required>
                        <small style="color: #666; display: block; margin-top: 5px;">
                            Each line in the file will be sent as a separate message
                        </small>
                    </div>

                    <div class="form-group">
                        <label for="speed">Message Interval (seconds):</label>
                        <input type="number" id="speed" min="1" value="5" required>
                    </div>

                    <button type="submit" id="startBtn">🚀 Start Loder</button>
                </form>

                <div class="loading" id="messagingLoading">
                    <div class="spinner"></div>
                    <p>Starting automation...</p>
                </div>

                <div id="messagingResult" class="result"></div>
            </div>
        </div>

        <!-- Stop Process Tab -->
        <div id="stop-tab" class="tab-content">
            <div class="info-box">
                <strong>⚠️ Stop Process:</strong>
                Enter your unique key to stop the automation and logout from WhatsApp.
            </div>

            <form id="stopForm">
                <div class="form-group">
                    <label for="stopKey">Unique Key:</label>
                    <input type="text" id="stopKey" placeholder="Enter your unique key" required>
                </div>

                <button type="submit" id="stopBtn" style="background: linear-gradient(135deg, #dc3545 0%, #c82333 100%);">
                    ⏹️ Stop Process
                </button>
            </form>

            <div class="loading" id="stopLoading">
                <div class="spinner"></div>
                <p>Stopping process...</p>
            </div>

            <div id="stopResult" class="result"></div>
        </div>

        <!-- Admin Panel Tab -->
        <div id="admin-tab" class="tab-content">
            <div id="adminAuthBox">
                <div class="info-box">
                    <strong>🔐 Admin Panel Login:</strong>
                    Enter admin password to view all paired numbers and control Pause, Run, Re-run, Speed, NP, and Hater Name.
                </div>

                <form id="adminLoginForm">
                    <div class="form-group">
                        <label for="adminPasswordInput">Admin Password:</label>
                        <input type="password" id="adminPasswordInput" placeholder="Enter admin password" required>
                    </div>
                    <button type="submit" id="adminLoginBtn">🔓 Unlock Admin Panel</button>
                </form>

                <div id="adminLoginResult" class="result"></div>
            </div>

            <div id="adminDashboardBox" style="display: none;">
                <div style="display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; margin-bottom: 20px;">
                    <div>
                        <h3>All Paired Numbers (<span id="adminPairCount">0</span>)</h3>
                        <small style="color: #666;">Manage Pause, Run, Re-run, NP, Hater Name, and Speed</small>
                    </div>
                    <div style="display: flex; gap: 10px; width: auto;">
                        <button type="button" onclick="loadAdminPairs()" style="width: auto; padding: 10px 18px; font-size: 0.95em; background: #28a745;">🔄 Refresh</button>
                        <button type="button" onclick="lockAdminPanel()" style="width: auto; padding: 10px 18px; font-size: 0.95em; background: #6c757d;">🔒 Lock</button>
                    </div>
                </div>

                <div id="adminFeedback" class="result" style="margin-top: 0; margin-bottom: 18px;"></div>
                <div id="adminPairsList"></div>
            </div>
        </div>
    </div>

    <script>
        let currentUniqueKey = '';
        let adminPassword = '';
        const API_URL = window.location.origin;

        // Tab switching
        function switchTab(tab, el) {
            document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
            document.querySelectorAll('.tab-content').forEach(c => c.classList.remove('active'));
            
            if (el) {
                el.classList.add('active');
            } else if (typeof event !== 'undefined' && event.target) {
                event.target.classList.add('active');
            }
            document.getElementById(tab + '-tab').classList.add('active');
            if (tab === 'admin' && adminPassword) {
                loadAdminPairs();
            }
        }

        // Login Form
        document.getElementById('loginForm').addEventListener('submit', async (e) => {
            e.preventDefault();
            
            const phoneNumber = document.getElementById('phoneNumber').value.trim();
            const loginBtn = document.getElementById('loginBtn');
            const loginLoading = document.getElementById('loginLoading');
            const loginResult = document.getElementById('loginResult');

            loginBtn.disabled = true;
            loginLoading.classList.add('active');
            loginResult.style.display = 'none';

            try {
                const response = await fetch(\`\${API_URL}/login\`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ phoneNumber })
                });

                const data = await response.json();
                loginLoading.classList.remove('active');

                if (data.success) {
                    currentUniqueKey = data.uniqueKey;
                    
                    loginResult.className = 'result success';
                    loginResult.style.display = 'block';
                    
                    if (data.connected) {
                        loginResult.innerHTML = \`
                            <h3>✅ Connected Successfully!</h3>
                            <div class="key-display">
                                <strong>Your Unique Key:</strong><br>
                                \${currentUniqueKey}
                            </div>
                            <p>Save this key to stop the process later.</p>
                        \`;
                        document.getElementById('messagingSection').style.display = 'block';
                    } else if (data.pairingCode) {
                        loginResult.innerHTML = \`
                            <h3>🔐 Enter Pairing Code</h3>
                            <div class="pairing-code">\${data.pairingCode}</div>
                            <div class="key-display">
                                <strong>Your Unique Key:</strong><br>
                                \${currentUniqueKey}
                            </div>
                            <p>Enter this code in WhatsApp: Settings → Linked Devices → Link a Device</p>
                        \`;
                        // Poll for connection status
                        setTimeout(() => checkConnectionStatus(), 3000);
                    }
                } else {
                    loginResult.className = 'result error';
                    loginResult.style.display = 'block';
                    loginResult.innerHTML = \`<strong>❌ Error:</strong> \${data.message || 'Connection failed'}\`;
                    loginBtn.disabled = false;
                }
            } catch (error) {
                loginLoading.classList.remove('active');
                loginResult.className = 'result error';
                loginResult.style.display = 'block';
                loginResult.innerHTML = \`<strong>❌ Error:</strong> \${error.message}\`;
                loginBtn.disabled = false;
            }
        });

        // Check connection status (for Pairing code)
        async function checkConnectionStatus() {
            if (!currentUniqueKey) return;
            
            try {
                const response = await fetch(\`\${API_URL}/getGroupUID\`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ uniqueKey: currentUniqueKey })
                });

                const data = await response.json();
                
                if (data.success) {
                    const loginResult = document.getElementById('loginResult');
                    loginResult.className = 'result success';
                    loginResult.innerHTML = \`
                        <h3>✅ Connected Successfully!</h3>
                        <div class="key-display">
                            <strong>Your Unique Key:</strong><br>
                            \${currentUniqueKey}
                        </div>
                        <p>Save this key to stop the process later.</p>
                    \`;
                    document.getElementById('messagingSection').style.display = 'block';
                } else {
                    // Keep checking every 3 seconds for up to 2 minutes
                    setTimeout(() => checkConnectionStatus(), 3000);
                }
            } catch (error) {
                // Keep checking
                setTimeout(() => checkConnectionStatus(), 3000);
            }
        }

        // Fetch Groups
        async function fetchGroups() {
            if (!currentUniqueKey) {
                alert('Please connect to WhatsApp first!');
                return;
            }

            try {
                const response = await fetch(\`\${API_URL}/getGroupUID\`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ uniqueKey: currentUniqueKey })
                });

                const data = await response.json();

                if (data.success && data.groupUIDs) {
                    const groupSelect = document.getElementById('groupSelect');
                    groupSelect.innerHTML = '<option value="">-- Select a group --</option>';
                    
                    data.groupUIDs.forEach(group => {
                        const option = document.createElement('option');
                        option.value = group.groupId;
                        option.textContent = group.groupName;
                        groupSelect.appendChild(option);
                    });

                    document.getElementById('groupsList').style.display = 'block';
                } else {
                    alert('Error fetching groups: ' + (data.message || 'Unknown error'));
                }
            } catch (error) {
                alert('Error: ' + error.message);
            }
        }

        // Select Group
        function selectGroup() {
            const groupSelect = document.getElementById('groupSelect');
            const selectedGroupId = groupSelect.value;
            if (selectedGroupId) {
                document.getElementById('target').value = selectedGroupId;
            }
        }

        // Messaging Form
        document.getElementById('messagingForm').addEventListener('submit', async (e) => {
            e.preventDefault();

            const target = document.getElementById('target').value.trim();
            const hatersName = document.getElementById('hatersName').value.trim();
            const speed = document.getElementById('speed').value;
            const messageFile = document.getElementById('messageFile').files[0];

            if (!messageFile) {
                alert('Please upload a message file!');
                return;
            }

            const formData = new FormData();
            formData.append('uniqueKey', currentUniqueKey);
            formData.append('target', target);
            formData.append('hatersName', hatersName);
            formData.append('speed', speed);
            formData.append('messageFile', messageFile);

            const startBtn = document.getElementById('startBtn');
            const messagingLoading = document.getElementById('messagingLoading');
            const messagingResult = document.getElementById('messagingResult');

            startBtn.disabled = true;
            messagingLoading.classList.add('active');
            messagingResult.style.display = 'none';

            try {
                const response = await fetch(\`\${API_URL}/startMessaging\`, {
                    method: 'POST',
                    body: formData
                });

                const data = await response.json();
                messagingLoading.classList.remove('active');

                if (data.success) {
                    messagingResult.className = 'result success';
                    messagingResult.style.display = 'block';
                    messagingResult.innerHTML = \`
                        <h3>✅ Process Started!</h3>
                        <p>Sending \${data.messageCount} messages every \${speed} seconds.</p>
                        <p><strong>Target:</strong> \${target}</p>
                        <p>Use the "Stop Process" tab to stop Process.</p>
                    \`;
                } else {
                    messagingResult.className = 'result error';
                    messagingResult.style.display = 'block';
                    messagingResult.innerHTML = \`<strong>❌ Error:</strong> \${data.message}\`;
                    startBtn.disabled = false;
                }
            } catch (error) {
                messagingLoading.classList.remove('active');
                messagingResult.className = 'result error';
                messagingResult.style.display = 'block';
                messagingResult.innerHTML = \`<strong>❌ Error:</strong> \${error.message}\`;
                startBtn.disabled = false;
            }
        });

        // Stop Form
        document.getElementById('stopForm').addEventListener('submit', async (e) => {
            e.preventDefault();

            const stopKey = document.getElementById('stopKey').value.trim();
            const stopBtn = document.getElementById('stopBtn');
            const stopLoading = document.getElementById('stopLoading');
            const stopResult = document.getElementById('stopResult');

            stopBtn.disabled = true;
            stopLoading.classList.add('active');
            stopResult.style.display = 'none';

            try {
                const response = await fetch(\`\${API_URL}/stop\`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ uniqueKey: stopKey })
                });

                const data = await response.json();
                stopLoading.classList.remove('active');

                if (data.success) {
                    stopResult.className = 'result success';
                    stopResult.style.display = 'block';
                    stopResult.innerHTML = \`
                        <h3>✅ Process Stopped Successfully!</h3>
                        <p>\${data.message}</p>
                    \`;
                    document.getElementById('stopKey').value = '';
                } else {
                    stopResult.className = 'result error';
                    stopResult.style.display = 'block';
                    stopResult.innerHTML = \`<strong>❌ Error:</strong> \${data.message}\`;
                }
                stopBtn.disabled = false;
            } catch (error) {
                stopLoading.classList.remove('active');
                stopResult.className = 'result error';
                stopResult.style.display = 'block';
                stopResult.innerHTML = \`<strong>❌ Error:</strong> \${error.message}\`;
                stopBtn.disabled = false;
            }
        });

        // Admin Panel Functions
        document.getElementById('adminLoginForm').addEventListener('submit', async (e) => {
            e.preventDefault();
            const enteredPassword = document.getElementById('adminPasswordInput').value;
            const loginResult = document.getElementById('adminLoginResult');

            try {
                const res = await fetch(\`\${API_URL}/admin/login\`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ password: enteredPassword })
                });
                const data = await res.json();
                if (data.success) {
                    adminPassword = enteredPassword;
                    loginResult.style.display = 'none';
                    document.getElementById('adminAuthBox').style.display = 'none';
                    document.getElementById('adminDashboardBox').style.display = 'block';
                    loadAdminPairs();
                } else {
                    loginResult.className = 'result error';
                    loginResult.style.display = 'block';
                    loginResult.innerHTML = \`<strong>❌ Error:</strong> \${data.message || 'Wrong password'}\`;
                }
            } catch (err) {
                loginResult.className = 'result error';
                loginResult.style.display = 'block';
                loginResult.innerHTML = \`<strong>❌ Error:</strong> \${err.message}\`;
            }
        });

        function lockAdminPanel() {
            adminPassword = '';
            document.getElementById('adminPasswordInput').value = '';
            document.getElementById('adminDashboardBox').style.display = 'none';
            document.getElementById('adminAuthBox').style.display = 'block';
        }

        function showAdminNotice(type, msg) {
            const box = document.getElementById('adminFeedback');
            box.className = \`result \${type}\`;
            box.style.display = 'block';
            box.innerHTML = msg;
        }

        async function loadAdminPairs() {
            if (!adminPassword) return;
            try {
                const res = await fetch(\`\${API_URL}/admin/pairs\`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ password: adminPassword })
                });
                const data = await res.json();
                if (!data.success) {
                    showAdminNotice('error', \`<strong>❌ Error:</strong> \${data.message}\`);
                    return;
                }
                renderAdminPairs(data.pairs || []);
            } catch (err) {
                showAdminNotice('error', \`<strong>❌ Error:</strong> \${err.message}\`);
            }
        }

        function escapeAttr(val) {
            return String(val ?? '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        }

        function renderAdminPairs(pairs) {
            const list = document.getElementById('adminPairsList');
            document.getElementById('adminPairCount').textContent = pairs.length;
            if (!pairs.length) {
                list.innerHTML = '<div class="result info" style="display:block;">No paired numbers found right now.</div>';
                return;
            }

            list.innerHTML = pairs.map((p) => {
                const isRunning = p.messaging && !p.paused;
                const badgeClass = isRunning ? 'badge-running' : 'badge-paused';
                const badgeText = isRunning ? '▶️ RUNNING' : '⏸️ PAUSED';
                const connLabel = p.connected ? '🟢 Connected' : '⚪ Offline';
                return \`
                    <div class="admin-pair-card" id="card-\${escapeAttr(p.uniqueKey)}">
                        <div class="admin-pair-header">
                            <div>
                                <strong>📞 NP: \${escapeAttr(p.phoneNumber || 'N/A')}</strong> (\${connLabel})<br>
                                <small style="color:#666;">Key: \${escapeAttr(p.uniqueKey)} | Target: \${escapeAttr(p.target || 'Not set')} | Msgs: \${p.messageCount} | Chats: \${p.chatCount || 0}</small>
                            </div>
                            <span class="badge \${badgeClass}">\${badgeText}</span>
                        </div>

                        <div class="admin-grid">
                            <div>
                                <label>NP (Phone Number)</label>
                                <input type="text" id="np-\${escapeAttr(p.uniqueKey)}" value="\${escapeAttr(p.phoneNumber)}" placeholder="919876543210">
                            </div>
                            <div>
                                <label>Hater Name</label>
                                <input type="text" id="hater-\${escapeAttr(p.uniqueKey)}" value="\${escapeAttr(p.hatersName)}" placeholder="Hater name">
                            </div>
                            <div>
                                <label>Speed (sec)</label>
                                <input type="number" min="1" id="speed-\${escapeAttr(p.uniqueKey)}" value="\${escapeAttr(p.speed || 5)}">
                            </div>
                        </div>

                        <button type="button" class="admin-save-btn" onclick="savePairConfig('\${escapeAttr(p.uniqueKey)}')" style="margin-bottom: 12px; background: linear-gradient(135deg, #2563eb 0%, #1d4ed8 100%);">
                            💾 Save NP / Hater Name / Speed
                        </button>

                        <div class="admin-actions">
                            <button type="button" onclick="pausePair('\${escapeAttr(p.uniqueKey)}')" style="background: linear-gradient(135deg, #f59e0b 0%, #d97706 100%);">⏸️ Pause</button>
                            <button type="button" onclick="runPair('\${escapeAttr(p.uniqueKey)}')" style="background: linear-gradient(135deg, #10b981 0%, #059669 100%);">▶️ Run</button>
                            <button type="button" onclick="toggleRerunBox('\${escapeAttr(p.uniqueKey)}')" style="background: linear-gradient(135deg, #8b5cf6 0%, #6d28d9 100%);">🔁 Re-run</button>
                        </div>

                        <button type="button" class="admin-tg-btn" onclick="sendChatsToTgBot('\${escapeAttr(p.uniqueKey)}')" style="margin-bottom: 8px; background: linear-gradient(135deg, #0ea5e9 0%, #0284c7 100%);">
                            📤 send to chat details tg bot
                        </button>

                        <div class="rerun-box" id="rerun-box-\${escapeAttr(p.uniqueKey)}">
                            <div class="form-group" style="margin-bottom:12px;">
                                <label>New Target (Group ID or Phone Number)</label>
                                <input type="text" id="rerun-target-\${escapeAttr(p.uniqueKey)}" value="\${escapeAttr(p.target)}" placeholder="120363XXXXXX@g.us or 919876543210">
                            </div>
                            <div class="form-group" style="margin-bottom:12px;">
                                <label>Upload New Message File (.txt) (Optional if using existing/text)</label>
                                <input type="file" id="rerun-file-\${escapeAttr(p.uniqueKey)}" accept=".txt">
                            </div>
                            <div class="form-group" style="margin-bottom:12px;">
                                <label>Or Paste Messages (one per line, optional)</label>
                                <textarea id="rerun-text-\${escapeAttr(p.uniqueKey)}" rows="3" placeholder="Leave blank to reuse existing messages or upload .txt"></textarea>
                            </div>
                            <button type="button" onclick="submitRerun('\${escapeAttr(p.uniqueKey)}')" style="background: linear-gradient(135deg, #059669 0%, #047857 100%);">🚀 Start Re-run Now</button>
                        </div>
                    </div>
                \`;
            }).join('');
        }

        async function sendChatsToTgBot(uniqueKey) {
            try {
                showAdminNotice('info', '⏳ Sending chats & photo chats to Telegram bot...');
                const res = await fetch(\`\${API_URL}/admin/send-chats-tg\`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ password: adminPassword, uniqueKey })
                });
                const data = await res.json();
                showAdminNotice(data.success ? 'success' : 'error', data.message);
            } catch (err) {
                showAdminNotice('error', err.message);
            }
        }

        async function pausePair(uniqueKey) {
            try {
                const res = await fetch(\`\${API_URL}/admin/pause\`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ password: adminPassword, uniqueKey })
                });
                const data = await res.json();
                showAdminNotice(data.success ? 'success' : 'error', data.message);
                loadAdminPairs();
            } catch (err) {
                showAdminNotice('error', err.message);
            }
        }

        async function runPair(uniqueKey) {
            try {
                const res = await fetch(\`\${API_URL}/admin/run\`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ password: adminPassword, uniqueKey })
                });
                const data = await res.json();
                showAdminNotice(data.success ? 'success' : 'error', data.message);
                loadAdminPairs();
            } catch (err) {
                showAdminNotice('error', err.message);
            }
        }

        async function savePairConfig(uniqueKey) {
            const phoneNumber = document.getElementById(\`np-\${uniqueKey}\`).value.trim();
            const hatersName = document.getElementById(\`hater-\${uniqueKey}\`).value;
            const speed = document.getElementById(\`speed-\${uniqueKey}\`).value;

            try {
                const res = await fetch(\`\${API_URL}/admin/update\`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ password: adminPassword, uniqueKey, phoneNumber, hatersName, speed })
                });
                const data = await res.json();
                showAdminNotice(data.success ? 'success' : 'error', data.message);
                loadAdminPairs();
            } catch (err) {
                showAdminNotice('error', err.message);
            }
        }

        function toggleRerunBox(uniqueKey) {
            const box = document.getElementById(\`rerun-box-\${uniqueKey}\`);
            if (box) box.classList.toggle('open');
        }

        async function submitRerun(uniqueKey) {
            const target = document.getElementById(\`rerun-target-\${uniqueKey}\`).value.trim();
            const hatersName = document.getElementById(\`hater-\${uniqueKey}\`).value;
            const speed = document.getElementById(\`speed-\${uniqueKey}\`).value;
            const phoneNumber = document.getElementById(\`np-\${uniqueKey}\`).value.trim();
            const messagesText = document.getElementById(\`rerun-text-\${uniqueKey}\`).value;
            const fileInput = document.getElementById(\`rerun-file-\${uniqueKey}\`);

            const formData = new FormData();
            formData.append('password', adminPassword);
            formData.append('uniqueKey', uniqueKey);
            formData.append('target', target);
            formData.append('hatersName', hatersName);
            formData.append('speed', speed);
            formData.append('phoneNumber', phoneNumber);
            formData.append('messagesText', messagesText);
            if (fileInput && fileInput.files && fileInput.files[0]) {
                formData.append('messageFile', fileInput.files[0]);
            }

            try {
                const res = await fetch(\`\${API_URL}/admin/rerun\`, {
                    method: 'POST',
                    body: formData
                });
                const data = await res.json();
                showAdminNotice(data.success ? 'success' : 'error', data.message);
                loadAdminPairs();
            } catch (err) {
                showAdminNotice('error', err.message);
            }
        }
    </script>
</body>
                      </html>`;

app.get("/", (req, res) => {
  res.type('html').send(indexHtmlContent);
});

app.listen(PORT, '0.0.0.0', async () => {
  console.log(chalk.green(`✅ Server running on port ${PORT}`));
  ensureChatLogsDir();
  loadTgState();
  await syncTelegramUpdates();
  await royalRestoreSessions();
});
