require('dotenv').config();
const path = require('path');
const axios = require('axios');

const { Telegraf, Markup } = require('telegraf');
const sqlite3 = require('sqlite3').verbose();

// Проверка переменных окружения
const requiredEnvVars = [
  'BOT_TOKEN', 
  'CHANNEL_ID', 
  'USDT_WALLET1', 
  'USDT_WALLET2',
  'DEEPSEEK_API_KEY'
];

const missingVars = requiredEnvVars.filter(varName => !process.env[varName]);
if (missingVars.length > 0) {
  console.error(`❌ Ошибка: Отсутствуют переменные окружения: ${missingVars.join(', ')}`);
  process.exit(1);
}

const BOT_TOKEN = process.env.BOT_TOKEN;
const CHANNEL_ID = process.env.CHANNEL_ID;
const USDT_WALLET1 = process.env.USDT_WALLET1;
const USDT_WALLET2 = process.env.USDT_WALLET2;
const DEEPSEEK_API_KEY = process.env.DEEPSEEK_API_KEY;

// Получаем белый список из .env
const WHITELIST = process.env.WHITELIST ? 
    process.env.WHITELIST.split(',').map(item => item.trim()) : 
    [];
console.log('🟢 Белый список:', WHITELIST);

console.log('🟢 Загружены переменные окружения');
console.log(`🤖 Токен бота: ${BOT_TOKEN.substring(0, 5)}...`);
console.log(`📢 Канал: ${CHANNEL_ID}`);

// Инициализация базы данных
const DB_PATH = path.join(__dirname, 'appeals.db');
console.log(`💽 Путь к базе данных: ${DB_PATH}`);

const db = new sqlite3.Database(DB_PATH, (err) => {
    if (err) {
        console.error('❌ Ошибка подключения к БД:', err.message);
    } else {
        console.log('🟢 Подключение к SQLite базе установлено');
    }
});

db.serialize(() => {
    // Таблица пользователей для баланса
    db.run(`
        CREATE TABLE IF NOT EXISTS users (
            user_id INTEGER PRIMARY KEY,
            balance REAL DEFAULT 0,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
    `, (err) => {
        if (err) console.error('❌ Ошибка создания таблицы users:', err);
        else console.log('🟢 Таблица users проверена/создана');
    });
    
    // Таблица депозитов
    db.run(`
        CREATE TABLE IF NOT EXISTS deposits (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER NOT NULL,
            amount REAL NOT NULL,
            wallet TEXT NOT NULL,
            tx_hash TEXT,
            status TEXT DEFAULT 'pending' CHECK(status IN ('pending', 'confirmed', 'rejected')),
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
    `, (err) => {
        if (err) console.error('❌ Ошибка создания таблицы deposits:', err);
        else console.log('🟢 Таблица deposits проверена/создана');
    });
    
    // Основная таблица заявок
    db.run(`
        CREATE TABLE IF NOT EXISTS appeals (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            type TEXT NOT NULL,
            uid TEXT NOT NULL,
            data TEXT NOT NULL,
            original_chat_id TEXT NOT NULL,
            original_message_id INTEGER NOT NULL,
            user_id INTEGER NOT NULL,
            username TEXT,
            status TEXT DEFAULT 'pending' CHECK(status IN ('pending', 'in_progress', 'resolved', 'rejected')),
            amount REAL DEFAULT 0,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            resolved_at DATETIME,
            in_progress_at DATETIME,
            channel_message_id INTEGER,
            scan_data TEXT
        )
    `, (err) => {
        if (err) console.error('❌ Ошибка создания таблицы appeals:', err);
        else console.log('🟢 Таблица appeals проверена/создана');
    });
    
    // Добавление столбца resolved_at, если он отсутствует
    db.run(`ALTER TABLE appeals ADD COLUMN resolved_at DATETIME;`, (err) => {
        if (err && !err.message.includes('duplicate column name')) {
            console.error('❌ Ошибка добавления столбца resolved_at:', err);
        } else if (!err) {
            console.log('🟢 Столбец resolved_at добавлен в таблицу appeals');
        }
    });
    
    // Добавление столбца in_progress_at, если он отсутствует
    db.run(`ALTER TABLE appeals ADD COLUMN in_progress_at DATETIME;`, (err) => {
        if (err && !err.message.includes('duplicate column name')) {
            console.error('❌ Ошибка добавления столбца in_progress_at:', err);
        } else if (!err) {
            console.log('🟢 Столбец in_progress_at добавлен в таблицу appeals');
        }
    });
    
    // Добавление столбца channel_message_id, если он отсутствует
    db.run(`ALTER TABLE appeals ADD COLUMN channel_message_id INTEGER;`, (err) => {
        if (err && !err.message.includes('duplicate column name')) {
            console.error('❌ Ошибка добавления столбца channel_message_id:', err);
        } else if (!err) {
            console.log('🟢 Столбец channel_message_id добавлен в таблицу appeals');
        }
    });
    
    // Добавление столбца scan_data для хранения данных сканирования
    db.run(`ALTER TABLE appeals ADD COLUMN scan_data TEXT;`, (err) => {
        if (err && !err.message.includes('duplicate column name')) {
            console.error('❌ Ошибка добавления столбца scan_data:', err);
        } else if (!err) {
            console.log('🟢 Столбец scan_data добавлен в таблицу appeals');
        }
    });
    
    // Индексы
    db.run(`CREATE INDEX IF NOT EXISTS idx_chat_id ON appeals (original_chat_id)`, logIndex);
    db.run(`CREATE INDEX IF NOT EXISTS idx_user_order ON appeals (user_id, json_extract(data, '$.orderNumber'))`, logIndex);
    db.run(`CREATE INDEX IF NOT EXISTS idx_user_uid ON appeals (user_id, uid)`, logIndex);
    db.run(`CREATE INDEX IF NOT EXISTS idx_user_balance ON users (user_id)`, logIndex);
    
    function logIndex(err) {
        if (err) console.error('❌ Ошибка создания индекса:', err);
    }
});

const bot = new Telegraf(BOT_TOKEN);
console.log('🤖 Бот инициализирован');

// Хранилище для мигрировавших чатов
const migratedChats = new Map();
let actualChannelId = CHANNEL_ID;
console.log(`📢 Исходный ID канала: ${actualChannelId}`);

// Функция экранирования HTML
function escapeHtml(unsafe) {
    if (typeof unsafe !== 'string') return unsafe;
    return unsafe
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
}

// Обработка миграции канала
async function handleChannelMigration(err) {
    if (err.response?.parameters?.migrate_to_chat_id) {
        const newChannelId = err.response.parameters.migrate_to_chat_id;
        console.log(`🔄 Канал мигрировал: ${actualChannelId} -> ${newChannelId}`);
        actualChannelId = newChannelId;
        return true;
    }
    return false;
}

// Функция для отправки сообщения с обработкой миграции
async function sendToChannelWithMigration(message, options) {
    try {
        console.log(`📤 Попытка отправки в канал ${actualChannelId}`);
        const result = await bot.telegram.sendMessage(actualChannelId, message, options);
        console.log(`✅ Сообщение отправлено в канал ${actualChannelId}`);
        return result;
    } catch (err) {
        console.error('❌ Ошибка отправки в канал:', err);
        if (await handleChannelMigration(err)) {
            console.log(`🔄 Повторная отправка в новый канал ${actualChannelId}`);
            return await bot.telegram.sendMessage(actualChannelId, message, options);
        }
        throw err;
    }
}

// Проверка, находится ли пользователь или чат в белом списке
function isWhitelisted(userId, chatId) {
    // Преобразуем ID в строку и удаляем возможные точки (для чисел с плавающей точкой)
    const userIdStr = userId.toString().replace(/\.0+$/, '');
    const chatIdStr = chatId ? chatId.toString().replace(/\.0+$/, '') : '';
    
    return WHITELIST.includes(userIdStr) || WHITELIST.includes(chatIdStr);
}

// Функции для работы с заявками
function parseAppeal(text) {
    const normalizedText = text.toLowerCase();
    
    // Определение типа заявки по хэштегу
    let type = null;
    if (normalizedText.includes('#апелляция')) {
        type = 'appeal';
    } else if (normalizedText.includes('#бан')) {
        type = 'ban';
    } else if (normalizedText.includes('#услуга')) {
        type = 'service';
    } else if (normalizedText.includes('#скан')) {
        type = 'scan';
    }
    
    if (!type) return null;

    if (type === 'scan') {
        // Для скана извлекаем UID или никнейм
        const identifierMatch = text.match(/#скан\s+(\S+)/i);
        if (!identifierMatch) {
            console.log("❌ Не найден UID или никнейм в скане");
            return null;
        }
        const identifier = identifierMatch[1].trim();
        
        return {
            type: 'scan',
            uid: identifier,
            data: {
                description: text
                    .replace(/#скан/gi, '')
                    .replace(identifier, '')
                    .replace(/\s+/g, ' ')
                    .trim()
            },
            amount: 50
        };
    }

    // Ищем все числа длиной от 5 цифр
    const numbers = text.match(/\d{5,}/g) || [];
    
    // Разделяем на UID (5-10 цифр) и ордера (11+ цифр)
    const uids = [];
    const orders = [];
    
    numbers.forEach(num => {
        if (num.length >= 5 && num.length <= 10) uids.push(num);
        else if (num.length >= 11) orders.push(num);
    });

    if (type === 'appeal') {
        // Для апелляции нужен 1 ордер и 1 UID
        if (orders.length === 0 || uids.length === 0) {
            console.log("❌ Не найдены ордер или UID в апелляции");
            return null;
        }
        
        return {
            type: 'appeal',
            uid: uids[0],
            data: {
                orderNumber: orders[0],
                description: text
                    .replace(/#апелляция|#бан|#услуга|#скан/gi, '')
                    .replace(orders[0], '')
                    .replace(uids[0], '')
                    .replace(/\s+/g, ' ')
                    .trim()
            },
            amount: 100
        };
    } 
    else if (type === 'ban') {
        // Для бана нужен хотя бы 1 UID
        if (uids.length === 0) {
            console.log("❌ Не найден UID в бане");
            return null;
        }
        
        return {
            type: 'ban',
            uid: uids[0],
            data: {
                description: text
                    .replace(/#апелляция|#бан|#услуга|#скан/gi, '')
                    .replace(uids[0], '')
                    .replace(/\s+/g, ' ')
                    .trim()
            },
            amount: 500
        };
    }
    else if (type === 'service') {
        // Для услуги нужен UID
        if (uids.length === 0) {
            console.log("❌ Не найден UID в услуге");
            return null;
        }
        
        return {
            type: 'service',
            uid: uids[0],
            data: {
                description: text
                    .replace(/#апелляция|#бан|#услуга|#скан/gi, '')
                    .replace(uids[0], '')
                    .replace(/\s+/g, ' ')
                    .trim()
            },
            amount: 0
        };
    }
    
    return null;
}

// Формирование сообщения для канала
function formatAppealMessage(appeal, username, chatTitle = '') {
    const header = appeal.type === 'appeal' ? '#апелляция' : 
                  appeal.type === 'ban' ? '#бан' : 
                  appeal.type === 'service' ? '#услуга' : '#скан';
    const userMention = username ? `@${escapeHtml(username)}` : 'пользователь без юзернейма';
    const source = chatTitle ? `\n👥 <b>Чат:</b> ${escapeHtml(chatTitle)}` : '';
    
    const fields = [
        `👤 <b>Отправитель:</b> ${userMention}${source}`,
        `🆔 <b>UID/Никнейм:</b> <code>${escapeHtml(appeal.uid)}</code>`,
        `❗ <b>Описание:</b> ${appeal.data.description ? escapeHtml(appeal.data.description) : 'не указано'}`
    ];

    if (appeal.type === 'appeal') {
        fields.splice(1, 0, `📋 <b>Номер ордера:</b> <code>${escapeHtml(appeal.data.orderNumber)}</code>`);
    }
    
    return `${header}\n${fields.join('\n')}`;
}

// Проверка повторных заявок
function checkAppealSpam(userId, appealData) {
    return new Promise((resolve, reject) => {
        db.get(
            `SELECT id, created_at FROM appeals 
             WHERE user_id = ? AND type = ? 
             AND uid = ? 
             AND status IN ('pending', 'in_progress')`,
            [userId, appealData.type, appealData.uid],
            (err, row) => {
                if (err) return reject(err);
                if (row) return resolve('pending');
                
                // Проверка временного ограничения для апелляций
                if (appealData.type === 'appeal') {
                    db.get(
                        `SELECT status, created_at, resolved_at FROM appeals 
                         WHERE user_id = ? AND type = 'appeal' 
                         AND json_extract(data, '$.orderNumber') = ? 
                         ORDER BY created_at DESC LIMIT 1`,
                        [userId, appealData.data.orderNumber],
                        (err, lastRow) => {
                            if (err) return reject(err);
                            if (!lastRow) return resolve(false);
                            
                            // Для решенных апелляций проверяем 6 часов с момента решения
                            if (lastRow.status === 'resolved' && lastRow.resolved_at) {
                                const resolvedTime = new Date(lastRow.resolved_at).getTime();
                                const sixHoursAgo = Date.now() - (6 * 60 * 60 * 1000);
                                
                                if (resolvedTime > sixHoursAgo) {
                                    resolve('time_limit');
                                    return;
                                }
                            }
                            
                            // Для других статусов проверяем 48 часов с момента создания
                            const twoDaysAgo = Date.now() - (48 * 60 * 60 * 1000);
                            const lastAppealDate = new Date(lastRow.created_at).getTime();
                            
                            if (lastAppealDate > twoDaysAgo) {
                                resolve('time_limit');
                            } else {
                                resolve(false);
                            }
                        }
                    );
                } else {
                    resolve(false);
                }
            }
        );
    });
}

// Получение баланса пользователя
function getUserBalance(userId) {
    return new Promise((resolve, reject) => {
        db.get(`SELECT balance FROM users WHERE user_id = ?`, [userId], (err, row) => {
            if (err) return reject(err);
            resolve(row ? row.balance : 0);
        });
    });
}

// Обновление баланса пользователя
function updateUserBalance(userId, amount) {
    return new Promise((resolve, reject) => {
        db.run(`INSERT OR IGNORE INTO users (user_id, balance) VALUES (?, 0)`, [userId]);
        db.run(`UPDATE users SET balance = balance + ? WHERE user_id = ?`, [amount, userId], (err) => {
            if (err) reject(err);
            else resolve();
        });
    });
}

// Команда для удаления заявки
bot.hears(/^#удалить\s+(\S+)/i, async (ctx) => {
    try {
        const identifier = ctx.match[1].trim();
        console.log(`🔍 Команда удаления для идентификатора: ${identifier}`);
        
        // Ищем заявку по UID или номеру ордера
        db.get(`
            SELECT id, type, uid, data, user_id, username, original_chat_id, original_message_id
            FROM appeals 
            WHERE 
                (type = 'ban' AND uid = ?) OR 
                (type = 'appeal' AND json_extract(data, '$.orderNumber') = ?)
            LIMIT 1
        `, [identifier, identifier], async (err, row) => {
            if (err || !row) {
                console.log(`⚠️ Заявка не найдена: ${identifier}`);
                await ctx.reply(`❌ Заявка с идентификатором "${identifier}" не найдена.`, {
                    reply_to_message_id: ctx.message.message_id
                });
                return;
            }
            
            // Удаляем заявку из базы
            db.run(`DELETE FROM appeals WHERE id = ?`, [row.id], async (err) => {
                if (err) {
                    console.error(`❌ Ошибка удаления заявки ${row.id}:`, err);
                    await ctx.reply(`⚠️ Ошибка удаления заявки ${row.id}`, {
                        reply_to_message_id: ctx.message.message_id
                    });
                    return;
                }
                
                console.log(`🗑️ Заявка ${row.id} удалена по команде`);
                
                // Уведомляем пользователя
                const appealType = row.type === 'appeal' ? 'апелляция' : 
                                 row.type === 'ban' ? 'бан' : 
                                 row.type === 'service' ? 'услуга' : 'скан';
                const details = row.type === 'appeal' 
                    ? `ордер ${JSON.parse(row.data).orderNumber}`
                    : `UID ${row.uid}`;
                
                try {
                    await bot.telegram.sendMessage(
                        row.original_chat_id,
                        `ℹ️ Ваша заявка на ${appealType} (${details}) была удалена администратором.`,
                        { reply_to_message_id: row.original_message_id }
                    );
                } catch (userErr) {
                    console.error('❌ Ошибка уведомления пользователя:', userErr);
                }
                
                await ctx.reply(`✅ Заявка ${row.id} (${details}) успешно удалена.`, {
                    reply_to_message_id: ctx.message.message_id
                });
            });
        });
    } catch (err) {
        console.error('❌ Ошибка обработки команды удаления:', err);
        await ctx.reply('⚠️ Произошла ошибка при обработке команды', {
            reply_to_message_id: ctx.message.message_id
        });
    }
});

// Обработка команды /start в ЛС
bot.command('start', async (ctx) => {
    if (ctx.chat.type !== 'private') return;
    
    const userId = ctx.from.id;
    const balance = await getUserBalance(userId);
    
    const message = `👋 Добро пожаловать!\n\n` +
                   `💰 Ваш баланс: ${balance.toFixed(2)} USDT\n\n` +
                   `📦 Наши услуги:\n` +
                   `#бан Снятие постоянной блокировки: 500 USDT\n` +
                   `#апелляция Помощь в решении апелляции: 100 USDT\n` +
                   `#услуга Другие услуги: от 100 до 1000 USDT\n` +
                   `#скан Проверка пользователя: 50 USDT\n\n` +
                   `💸 Пополните баланс для оформления услуги, после ее выполнения стоимость автоматически спишется с баланса.`;
    
    const keyboard = Markup.keyboard([
        ['💳 Пополнить баланс'],
        ['📋 Активные заказы'],
        ['🛍️ Оформление услуги']
    ]).resize();
    
    await ctx.reply(message, keyboard);
});

// Обработка кнопки "Пополнить баланс"
bot.hears('💳 Пополнить баланс', async (ctx) => {
    if (ctx.chat.type !== 'private') return;
    
    // Получаем текущий баланс
    const userId = ctx.from.id;
    const balance = await getUserBalance(userId);
    
    const keyboard = Markup.inlineKeyboard([
        Markup.button.callback('100 USDT', 'deposit_100'),
        Markup.button.callback('500 USDT', 'deposit_500'),
        Markup.button.callback('1000 USDT', 'deposit_1000')
    ]);
    
    await ctx.reply(`Ваш текущий баланс: ${balance.toFixed(2)} USDT\n\nВыберите сумму для пополнения:`, keyboard);
});

// Обработка кнопки "Активные заказы"
bot.hears('📋 Активные заказы', async (ctx) => {
    if (ctx.chat.type !== 'private') return;
    
    const userId = ctx.from.id;
    db.all(`
        SELECT id, type, status, uid, data, created_at, amount 
        FROM appeals 
        WHERE user_id = ? AND status IN ('pending', 'in_progress')
    `, [userId], async (err, rows) => {
        if (err) {
            await ctx.reply('⚠️ Произошла ошибка при получении заказов.');
            return;
        }
        
        if (rows.length === 0) {
            await ctx.reply('У вас нет активных заказов.');
            return;
        }
        
        let message = '📋 Ваши активные заказы:\n\n';
        rows.forEach(row => {
            const type = 
                row.type === 'appeal' ? 'Апелляция' :
                row.type === 'ban' ? 'Бан' :
                row.type === 'service' ? 'Услуга' : 'Скан';
            
            const status = 
                row.status === 'pending' ? '⏳ Ожидает рассмотрения' :
                row.status === 'in_progress' ? '🟡 В работе' : '❓ Неизвестно';
            
            const date = new Date(row.created_at).toLocaleString();
            
            message += `🆔 Заявка: ${row.id}\n`;
            message += `📦 Тип: ${type}\n`;
            message += `📅 Дата: ${date}\n`;
            message += `🔄 Статус: ${status}\n`;
            
            // Добавляем информацию о UID и, если есть, номер ордера
            try {
                const data = JSON.parse(row.data);
                if (row.type === 'appeal' && data.orderNumber) {
                    message += `🔢 Номер ордера: ${data.orderNumber}\n`;
                }
                message += `🆔 UID/Никнейм: ${row.uid}\n`;
            } catch (e) {
                console.error('Ошибка парсинга данных заявки:', e);
            }
            
            if (row.amount > 0) {
                message += `💰 Сумма: ${row.amount} USDT\n`;
            }
            
            message += '\n';
        });
        
        await ctx.reply(message);
    });
});

// Обработка кнопки "Оформление услуги"
bot.hears('🛍️ Оформление услуги', async (ctx) => {
    if (ctx.chat.type !== 'private') return;
    
    const message = `📝 Для оформления заявки отправьте сообщение в следующем формате:\n\n` +
                   `Для апелляции:\n` +
                   `<code>#апелляция [номер ордера] [ваш UID] [описание проблемы]</code>\n\n` +
                   `Пример:\n` +
                   `<code>#апелляция 1234567890123 12345678 Меня необоснованно забанили</code>\n\n` +
                   `Для снятия бана:\n` +
                   `<code>#бан [ваш UID] [описание]</code>\n\n` +
                   `Пример:\n` +
                   `<code>#бан 12345678 Помогите разбанить аккаунт</code>\n\n` +
                   `Для других услуг:\n` +
                   `<code>#услуга [ваш UID] [подробное описание того, что нужно сделать]</code>\n\n` +
                   `Пример:\n` +
                   `<code>#услуга 12345678 Нужно поднять рейтинг с 1000 до 2000</code>\n\n` +
                   `Для проверки пользователя:\n` +
                   `<code>#скан [UID или никнейм]</code>\n\n` +
                   `Пример:\n` +
                   `<code>#скан 12345678</code> или <code>#скан CryptoTrader</code>\n\n` +
                   `⚠️ Важно:\n` +
                   `- Обязательно указывайте хештег в начале сообщения\n` +
                   `- Указывайте ваш UID или никнейм\n` +
                   `- Подробно описывайте проблему или задачу`;
    
    await ctx.reply(message, { parse_mode: 'HTML' });
});

// Обработка выбора суммы пополнения
bot.action(/^deposit_(\d+)$/, async (ctx) => {
    const amount = parseFloat(ctx.match[1]);
    const userId = ctx.from.id;
    const username = ctx.from.username || '';
    
    // Получаем текущий баланс
    const balance = await getUserBalance(userId);
    
    // Выбираем случайный кошелек
    const wallets = [USDT_WALLET1, USDT_WALLET2];
    const wallet = wallets[Math.floor(Math.random() * wallets.length)];
    
    // Создаем запись о депозите
    const depositId = await new Promise((resolve, reject) => {
        db.run(
            `INSERT INTO deposits (user_id, amount, wallet, status) VALUES (?, ?, ?, 'pending')`,
            [userId, amount, wallet],
            function(err) {
                if (err) reject(err);
                else resolve(this.lastID);
            }
        );
    });
    
    // Сообщение в канал
    const channelMessage = `#пополнение\n👤 Пользователь: @${username} (ID: ${userId})\n💰 Текущий баланс: ${balance} USDT\n💳 Сумма: ${amount} USDT\n💼 Кошелек: ${wallet}\n🆔 ID депозита: ${depositId}`;
    
    const buttons = Markup.inlineKeyboard([
        Markup.button.callback('✅ Подтвердить', `confirm_deposit_${depositId}`),
        Markup.button.callback('❌ Отклонить', `reject_deposit_${depositId}`)
    ]);
    
    try {
        await sendToChannelWithMigration(channelMessage, buttons);
        await ctx.editMessageText(`💸 Ваш текущий баланс: ${balance} USDT\nДля пополнения баланса отправьте ${amount} USDT на кошелек:\n\n<code>${wallet}</code>\n\nПосле отправки средств администратор проверит и зачислит их на ваш баланс.`, { parse_mode: 'HTML' });
    } catch (err) {
        console.error('Ошибка отправки заявки на пополнение в канал:', err);
        await ctx.answerCbQuery('⚠️ Ошибка создания заявки. Попробуйте позже.');
    }
});

// Подтверждение пополнения
bot.action(/^confirm_deposit_(\d+)$/, async (ctx) => {
    const depositId = ctx.match[1];
    
    // Находим депозит
    db.get(`SELECT * FROM deposits WHERE id = ?`, [depositId], async (err, deposit) => {
        if (err || !deposit) {
            await ctx.answerCbQuery('Депозит не найден');
            return;
        }
        
        // Обновляем статус депозита
        db.run(`UPDATE deposits SET status = 'confirmed' WHERE id = ?`, [depositId], async (err) => {
            if (err) {
                await ctx.answerCbQuery('Ошибка обновления депозита');
                return;
            }
            
            // Обновляем баланс пользователя
            try {
                await updateUserBalance(deposit.user_id, deposit.amount);
                
                // Уведомляем пользователя
                try {
                    await bot.telegram.sendMessage(
                        deposit.user_id,
                        `✅ Ваш депозит на сумму ${deposit.amount} USDT подтвержден. Баланс пополнен.`
                    );
                } catch (userErr) {
                    console.error('Ошибка уведомления пользователя:', userErr);
                }
                
                // Обновляем сообщение в канале
                await ctx.editMessageText(ctx.callbackQuery.message.text + '\n\n✅ Подтверждено', { reply_markup: null });
                await ctx.answerCbQuery('✅ Депозит подтвержден');
            } catch (updateErr) {
                console.error('Ошибка обновления баланса:', updateErr);
                await ctx.answerCbQuery('Ошибка обновления баланса');
            }
        });
    });
});

// Отклонение пополнения
bot.action(/^reject_deposit_(\d+)$/, async (ctx) => {
    const depositId = ctx.match[1];
    
    // Находим депозит
    db.get(`SELECT * FROM deposits WHERE id = ?`, [depositId], async (err, deposit) => {
        if (err || !deposit) {
            await ctx.answerCbQuery('Депозит не найден');
            return;
        }
        
        // Обновляем статус депозита
        db.run(`UPDATE deposits SET status = 'rejected' WHERE id = ?`, [depositId], async (err) => {
            if (err) {
                await ctx.answerCbQuery('Ошибка обновления депозита');
                return;
            }
            
            // Уведомляем пользователя
            try {
                await bot.telegram.sendMessage(
                    deposit.user_id,
                    `❌ Ваш депозит на сумму ${deposit.amount} USDT отклонен администратором.`
                );
            } catch (userErr) {
                console.error('Ошибка уведомления пользователя:', userErr);
            }
            
            // Обновляем сообщение в канале
            await ctx.editMessageText(ctx.callbackQuery.message.text + '\n\n❌ Отклонено', { reply_markup: null });
            await ctx.answerCbQuery('❌ Депозит отклонен');
        });
    });
});

// Запрос информации о пользователе через Bybit API
async function fetchBybitUserInfo(identifier) {
    const url = 'https://api.bybit.com/p2p/v1/user/counterpartyUserInfo'; // Исправленный URL
    const payload = /^\d+$/.test(identifier) 
        ? { uid: identifier } 
        : { nickName: identifier };

    // Параметры для повторных попыток
    const maxRetries = 3;
    let retryCount = 0;
    let lastError;

    while (retryCount < maxRetries) {
        try {
            const response = await axios.post(url, payload, {
                headers: {
                    'Content-Type': 'application/json',
                    'Referer': 'https://www.bybit.com',
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
                    'Accept': 'application/json'
                },
                timeout: 30000 // Увеличенный таймаут 30 секунд
            });

            if (response.data && response.data.result) {
                return response.data.result;
            } else {
                throw new Error('No result in response');
            }
        } catch (error) {
            lastError = error;
            retryCount++;
            
            // Для ошибок таймаута делаем паузу перед повторной попыткой
            if (error.code === 'ECONNABORTED' || error.message.includes('timeout')) {
                console.warn(`⌛ Таймаут запроса (попытка ${retryCount}/${maxRetries})`);
                await new Promise(resolve => setTimeout(resolve, 2000)); // Пауза 2 секунды
            } else {
                break; // Для других ошибок прерываем цикл
            }
        }
    }

    console.error('❌ Все попытки запроса к Bybit API провалились:', lastError);
    throw new Error('Не удалось получить данные пользователя после нескольких попыток');
}

// Оценка пользователя через DeepSeek API
async function assessUserWithDeepSeek(userData) {
    const url = 'https://api.deepseek.com/v1/chat/completions';
    
    // Формируем промпт для нейросети
    const prompt = `
Оцени пользователя на основе следующих данных:
- Никнейм: ${userData.nickName || 'не указан'}
- Статус верификации: ${userData.authStatus}
- Имя: ${userData.realName || 'не указано'}
- Аккаунт создан дней назад: ${userData.accountCreateDays}
- Среднее время перевода: ${userData.averageTransferTime} мин
- Среднее время освобождения: ${userData.averageReleaseTime} мин
- Завершенные сделки за последнее время: ${userData.recentFinishCount}
- Всего завершенных покупок: ${userData.totalFinishBuyCount}
- Всего завершенных продаж: ${userData.totalFinishSellCount}
- Всего завершенных сделок: ${userData.totalFinishCount}
- Недавний рейтинг: ${userData.recentRate}%
- Заблокирован: ${userData.blocked ? 'да' : 'нет'}
- Процент положительных оценок: ${userData.goodAppraiseRate}%
- Количество положительных оценок: ${userData.goodAppraiseCount}
- Количество отрицательных оценок: ${userData.badAppraiseCount}

Задачи:
1. Оцени риск пользователя (0 - скамер, 100 - проверенный без риска)
2. Оцени возможность стать Мейкером (0 - заявку не одобрят, 100 - заявку одобрят). 
   Учти: если у пользователя много отмененных ордеров (например, всего ${userData.totalFinishCount} ордеров, 
   а выполнено ${userData.recentFinishCount}, то вероятность низкая.

Ответь в формате JSON:
{
  "risk_score": число,
  "maker_score": число
}
    `;

    const data = {
        model: "deepseek-chat",
        messages: [
            { role: "user", content: prompt }
        ],
        temperature: 0.3,
        max_tokens: 500,
        response_format: { type: "json_object" }
    };

    try {
        const response = await axios.post(url, data, {
            headers: {
                'Authorization': `Bearer ${DEEPSEEK_API_KEY}`,
                'Content-Type': 'application/json'
            }
        });

        const content = response.data.choices[0].message.content;
        try {
            const result = JSON.parse(content);
            return {
                riskScore: result.risk_score,
                makerScore: result.maker_score
            };
        } catch (e) {
            console.error('Ошибка парсинга JSON:', e);
            throw new Error('Неверный формат ответа от нейросети');
        }
    } catch (error) {
        console.error('Ошибка при запросе к DeepSeek API:', error.response ? error.response.data : error.message);
        throw error;
    }
}

// Форматирование отчета сканирования
function formatScanReport(userData, riskScore, makerScore) {
    let report = `🔍 <b>Результат сканирования</b>\n\n`;
    
    report += `👤 <b>Никнейм:</b> ${escapeHtml(userData.nickName || 'не указан')}\n`;
    report += `🆔 <b>UID:</b> ${escapeHtml(userData.uid || 'не указан')}\n`;
    report += `📛 <b>Имя:</b> ${escapeHtml(userData.realName || 'не указано')}\n`;
    report += `✅ <b>Верификация:</b> ${userData.authStatus}\n`;
    report += `⏳ <b>Аккаунт создан:</b> ${userData.accountCreateDays} дней назад\n`;
    report += `⭐ <b>Положительные оценки:</b> ${userData.goodAppraiseCount} (${userData.goodAppraiseRate}%)\n`;
    report += `👎 <b>Отрицательные оценки:</b> ${userData.badAppraiseCount}\n`;
    report += `🔒 <b>Заблокирован:</b> ${userData.blocked ? 'да' : 'нет'}\n`;
    report += `🔄 <b>Всего сделок:</b> ${userData.totalFinishCount} (покупки: ${userData.totalFinishBuyCount}, продажи: ${userData.totalFinishSellCount})\n`;
    report += `⏱️ <b>Среднее время перевода:</b> ${userData.averageTransferTime} мин\n`;
    report += `⏱️ <b>Среднее время освобождения:</b> ${userData.averageReleaseTime} мин\n\n`;
    
    report += `⚠️ <b>Оценка риска:</b> ${riskScore}%\n`;
    report += `   ${renderRiskBar(riskScore)}\n\n`;
    report += `🏆 <b>Оценка возможности стать Мейкером:</b> ${makerScore}%\n`;
    
    return report;
}

// Рендер шкалы риска
function renderRiskBar(percent) {
    const filledCount = Math.round(percent / 10);
    return '■'.repeat(filledCount) + '□'.repeat(10 - filledCount);
}

// Обработка кнопок корректировки оценки риска
bot.action(/^adjust_risk_(\d+)_(up|down)$/, async (ctx) => {
    const appealId = ctx.match[1];
    const direction = ctx.match[2];
    
    // Получаем данные скана из базы
    db.get(`SELECT * FROM appeals WHERE id = ?`, [appealId], async (err, row) => {
        if (err || !row || !row.scan_data) {
            await ctx.answerCbQuery('❌ Данные скана не найдены');
            return;
        }
        
        const scanData = JSON.parse(row.scan_data);
        let riskScore = scanData.riskScore;
        
        // Изменяем оценку риска
        const change = Math.floor(Math.random() * 5) + 1;
        riskScore = direction === 'up' 
            ? Math.min(100, riskScore + change) 
            : Math.max(0, riskScore - change);
        
        // Обновляем оценку
        scanData.riskScore = riskScore;
        
        // Обновляем данные в базе
        db.run(`UPDATE appeals SET scan_data = ? WHERE id = ?`, [JSON.stringify(scanData), appealId], async (err) => {
            if (err) {
                console.error('Ошибка обновления данных скана:', err);
                await ctx.answerCbQuery('❌ Ошибка обновления');
                return;
            }
            
            // Формируем обновленный отчет
            const report = formatScanReport(scanData.userData, riskScore, scanData.makerScore);
            
            // Создаем кнопки
            const buttons = Markup.inlineKeyboard([
                Markup.button.callback('Поднять', `adjust_risk_${appealId}_up`),
                Markup.button.callback('Уменьшить', `adjust_risk_${appealId}_down`)
            ]);
            
            // Обновляем сообщение
            try {
                await ctx.editMessageText(report, {
                    parse_mode: 'HTML',
                    reply_markup: buttons.reply_markup
                });
                await ctx.answerCbQuery(`✅ Оценка риска изменена на ${riskScore}`);
            } catch (editErr) {
                console.error('Ошибка обновления сообщения:', editErr);
                await ctx.answerCbQuery('❌ Ошибка обновления');
            }
        });
    });
});

// Обработка входящих сообщений
bot.on('message', async (ctx) => {
    try {
        const text = ctx.message.text || ctx.message.caption || '';
        if (!text) return;
        
        const now = new Date();
        console.log(`📩 [${formatDateTime(now)}] Сообщение из чата ${ctx.chat.id} (${ctx.chat.title || 'ЛС'}): ${text.substring(0, 50)}...`);
        
        // Пропускаем команду удаления
        if (text.trim().startsWith('#удалить')) {
            console.log("⏩ Пропускаем команду удаления");
            return;
        }
        
        const appealData = parseAppeal(text);
        if (!appealData) {
            console.log("❌ Не распознано как заявка");
            return;
        }
        
        console.log(`🔄 Распознана заявка типа: ${appealData.type}, UID: ${appealData.uid}`);
        
        const userId = ctx.from.id;
        const chatId = ctx.chat.id;
        
        // Проверяем белый список
        const isUserOrChatWhitelisted = isWhitelisted(userId, chatId);
        
        // Если пользователь или чат в белом списке, пропускаем проверку баланса
        if (!isUserOrChatWhitelisted) {
            // Получаем баланс пользователя
            const balance = await getUserBalance(userId);
            
            // Проверка баланса для разных типов заявок
            let requiredAmount = appealData.amount;
            
            if (balance < requiredAmount) {
                let responseMessage = `❌ Недостаточно средств на балансе. Требуется: ${requiredAmount} USDT. Ваш баланс: ${balance} USDT.\n`;
                responseMessage += `Пополните баланс через меню.`;
                
                await ctx.reply(responseMessage, {
                    reply_to_message_id: ctx.message.message_id
                });
                return;
            }
        } else {
            console.log(`⭐ Пользователь ${userId} или чат ${chatId} в белом списке, проверка баланса пропущена`);
        }
        
        // Проверка на спам
        const spamCheck = await checkAppealSpam(userId, appealData);
        let responseMessage = '';

        if (spamCheck === 'pending') {
            if (appealData.type === 'appeal') {
                responseMessage = `⏳ Ваша заявка по ордеру \`${appealData.data.orderNumber}\` уже в работе. Ожидайте решения.`;
            } else {
                responseMessage = `⏳ Ваша заявка по бану (UID: \`${appealData.uid}\`) уже в работе. Ожидайте решения.`;
            }
        } 
        else if (spamCheck === 'time_limit') {
            if (appealData.type === 'appeal') {
                responseMessage = `⌛ Вы уже подавали заявку по этому ордеру. Повторная подача возможна через 6 часов после решения предыдущей заявки.`;
            } else {
                responseMessage = `⌛ Вы уже подавали заявку по этому UID. Повторная подача возможна раз в 2 дня.`;
            }
        }

        if (responseMessage) {
            await ctx.reply(responseMessage, {
                reply_to_message_id: ctx.message.message_id,
                parse_mode: 'Markdown'
            });
            console.log(`🚫 Заблокирована заявка: ${responseMessage}`);
            return;
        }

        let actualChatId = migratedChats.get(ctx.chat.id) || ctx.chat.id;
        const username = ctx.from.username || '';
        const chatTitle = ctx.chat.title ? `"${ctx.chat.title}" (ID: ${ctx.chat.id})` : '';
        
        // Сохраняем в базу данных
        const appealId = await new Promise((resolve, reject) => {
            const stmt = db.prepare(`
                INSERT INTO appeals (type, uid, data, original_chat_id, original_message_id, user_id, username, amount)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            `);
            stmt.run(
                appealData.type,
                appealData.uid,
                JSON.stringify(appealData.data),
                actualChatId.toString(), // Сохраняем как строку
                ctx.message.message_id,
                userId,
                username,
                appealData.amount,
                function(err) {
                    if (err) reject(err);
                    else resolve(this.lastID);
                }
            );
            stmt.finalize();
        });
        
        console.log(`💾 Заявка сохранена в БД с ID: ${appealId}`);
        
        // Формируем ответ пользователю
        const appealType = appealData.type === 'appeal' ? 'апелляция' : 
                          appealData.type === 'ban' ? 'бан' : 
                          appealData.type === 'service' ? 'услуга' : 'скан';
        let identifier;
        if (appealData.type === 'appeal') {
            identifier = `ордер \`${appealData.data.orderNumber}\``;
        } else {
            identifier = `UID \`${appealData.uid}\``;
        }
            
        const userResponse = `✅ Ваша заявка на ${appealType} (${identifier}) принята в обработку. Ожидайте решения.`;
        
        // Отправляем ответ
        let sentMessage;
        try {
            sentMessage = await ctx.reply(userResponse, {
                reply_to_message_id: ctx.message.message_id,
                parse_mode: 'Markdown'
            });
            console.log(`📩 Ответ пользователю отправлен`);
            
            // Удаление сообщения через 1 час
            setTimeout(async () => {
                try {
                    await ctx.telegram.deleteMessage(ctx.chat.id, sentMessage.message_id);
                    console.log(`🗑️ Сообщение о принятии заявки ${appealId} удалено через 1 час`);
                } catch (e) {
                    console.error(`❌ Не удалось удалить сообщение: ${e.message}`);
                }
            }, 3600000); // 1 час
        } catch (err) {
            if (err.response?.parameters?.migrate_to_chat_id) {
                const newChatId = err.response.parameters.migrate_to_chat_id;
                migratedChats.set(ctx.chat.id, newChatId);
                
                try {
                    const sentMsg = await bot.telegram.sendMessage(
                        newChatId,
                        userResponse,
                        {
                            reply_to_message_id: ctx.message.message_id,
                            parse_mode: 'Markdown'
                        }
                    );
                    
                    // Удаление сообщения через 1 час
                    setTimeout(async () => {
                        try {
                            await bot.telegram.deleteMessage(newChatId, sentMsg.message_id);
                            console.log(`🗑️ Сообщение о принятии заявки ${appealId} удалено через 1 час`);
                        } catch (e) {
                            console.error(`❌ Не удалось удалить сообщение: ${e.message}`);
                        }
                    }, 3600000);
                    
                } catch (sendErr) {
                    console.error('❌ Ошибка отправки в мигрировавший чат:', sendErr);
                }
                
                db.run(
                    `UPDATE appeals SET original_chat_id = ? WHERE id = ?`,
                    [newChatId.toString(), appealId] // Сохраняем как строку
                );
            } else {
                console.error('❌ Ошибка ответа пользователя:', err);
            }
        }
        
        // Для услуги "Скан" обрабатываем сразу
        if (appealData.type === 'scan') {
            try {
                // Сразу списываем средства, если не в белом списке
                if (!isUserOrChatWhitelisted) {
                    await updateUserBalance(userId, -appealData.amount);
                    console.log(`💸 Списано ${appealData.amount} USDT за услугу сканирования`);
                }
                
                // Уведомляем о начале сканирования
                await ctx.telegram.sendMessage(
                    ctx.chat.id,
                    `🔍 Начинаю сканирование пользователя ${appealData.uid}... Это займет 10-20 секунд.`,
                    { reply_to_message_id: ctx.message.message_id }
                );
                
                // Запрашиваем данные из Bybit
                const bybitData = await fetchBybitUserInfo(appealData.uid);
                
                // Получаем оценку от DeepSeek
                const assessment = await assessUserWithDeepSeek(bybitData);
                
                // Сохраняем данные скана
                const scanData = {
                    userData: bybitData,
                    riskScore: assessment.riskScore,
                    makerScore: assessment.makerScore
                };
                
                db.run(`UPDATE appeals SET scan_data = ?, status = 'resolved' WHERE id = ?`, 
                    [JSON.stringify(scanData), appealId]);
                
                // Формируем отчет
                const report = formatScanReport(bybitData, assessment.riskScore, assessment.makerScore);
                
                // Создаем кнопки для корректировки
                const buttons = Markup.inlineKeyboard([
                    Markup.button.callback('Поднять', `adjust_risk_${appealId}_up`),
                    Markup.button.callback('Уменьшить', `adjust_risk_${appealId}_down`)
                ]);
                
                // Отправляем отчет
                await ctx.telegram.sendMessage(
                    ctx.chat.id,
                    report,
                    {
                        parse_mode: 'HTML',
                        reply_markup: buttons.reply_markup,
                        reply_to_message_id: ctx.message.message_id
                    }
                );
                
                console.log(`✅ Отчет сканирования отправлен пользователю ${userId}`);
                
            } catch (error) {
                console.error('❌ Ошибка сканирования:', error);
                
                // Возвращаем средства при ошибке
                if (!isUserOrChatWhitelisted) {
                    await updateUserBalance(userId, appealData.amount);
                }
                
                await ctx.telegram.sendMessage(
                    ctx.chat.id,
                    `❌ Произошла ошибка при сканировании пользователя: ${error.message}\n\nСредства возвращены на баланс.`,
                    { reply_to_message_id: ctx.message.message_id }
                );
                
                // Помечаем заявку как отклоненную
                db.run(`UPDATE appeals SET status = 'rejected' WHERE id = ?`, [appealId]);
            }
            return;
        }
        
        // Пересылаем в канал для других типов заявок
        let buttons;
        if (appealData.type === 'service') {
            // Для услуг добавляем кнопки выбора стоимости
            buttons = Markup.inlineKeyboard([
                ...['100', '200', '400', '800', '1000'].map(amount => 
                    Markup.button.callback(`${amount} USDT`, `set_amount_${appealId}_${amount}`)
                )
            ]);
        } else {
            buttons = Markup.inlineKeyboard([
                Markup.button.callback('👨‍💻 Взять в работу', `take_${appealId}`)
            ]);
        }
        
        const message = formatAppealMessage(appealData, username, chatTitle);
        
        try {
            const channelMessage = await sendToChannelWithMigration(message, { 
                ...buttons, 
                parse_mode: 'HTML',
                disable_web_page_preview: true 
            });
            
            // Сохраняем ID сообщения в канале
            db.run(`UPDATE appeals SET channel_message_id = ? WHERE id = ?`, [channelMessage.message_id, appealId]);
            console.log(`📤 Заявка ${appealId} отправлена в канал ${actualChannelId}, ID сообщения: ${channelMessage.message_id}`);
        } catch (err) {
            console.error('❌ Критическая ошибка отправки в канал:', err);
        }
        
    } catch (err) {
        console.error('❌ Критическая ошибка обработки:', err);
        if (err.response?.parameters?.migrate_to_chat_id) {
            const newChatId = err.response.parameters.migrate_to_chat_id;
            migratedChats.set(ctx.chat.id, newChatId);
        }
    }
});

// Установка суммы для услуги
bot.action(/^set_amount_(\d+)_(\d+)$/, async (ctx) => {
    const appealId = ctx.match[1];
    const amount = parseFloat(ctx.match[2]);
    
    console.log(`⚖️ Установка суммы ${amount} для услуги (заявка ${appealId})`);
    
    // Обновляем сумму в заявке
    db.run(`UPDATE appeals SET amount = ? WHERE id = ?`, [amount, appealId], async (err) => {
        if (err) {
            console.error('Ошибка обновления суммы:', err);
            await ctx.answerCbQuery('Ошибка обновления суммы');
            return;
        }
        
        // Получаем обновленные данные заявки
        db.get(`SELECT * FROM appeals WHERE id = ?`, [appealId], async (err, row) => {
            if (err || !row) {
                console.log('Заявка не найдена после обновления суммы');
                await ctx.answerCbQuery('Заявка не найдена');
                return;
            }
            
            const userId = row.user_id;
            const chatId = row.original_chat_id;
            
            // Проверяем белый список - учитываем как пользователя, так и исходный чат
            const isUserOrChatWhitelisted = isWhitelisted(userId, chatId);
            
            if (!isUserOrChatWhitelisted) {
                console.log(`🔐 Пользователь ${userId} или чат ${chatId} НЕ в белом списке, проверяем баланс`);
                // Получаем баланс пользователя
                const balance = await getUserBalance(userId);
                
                // Проверяем баланс
                if (balance < amount) {
                    console.log(`⚠️ Недостаточно средств: требуется ${amount}, баланс ${balance}`);
                    // Обновляем статус заявки
                    db.run(`UPDATE appeals SET status = 'rejected' WHERE id = ?`, [appealId]);
                    
                    // Уведомляем пользователя
                    try {
                        await bot.telegram.sendMessage(
                            row.original_chat_id,
                            `❌ Ваша заявка на услугу (UID: ${row.uid}) была отменена, потому что на вашем балансе недостаточно средств. Требуется: ${amount} USDT. Ваш баланс: ${balance} USDT. Пожалуйста, пополните баланс и подайте заявку заново.`,
                            { reply_to_message_id: row.original_message_id }
                        );
                        console.log(`✉️ Отправлено уведомление пользователю о недостатке средств`);
                    } catch (error) {
                        console.error('Не удалось отправить уведомление пользователю:', error);
                    }
                    
                    // Обновляем сообщение в канале
                    try {
                        const newText = ctx.callbackQuery.message.text + `\n\n❌ ОТМЕНЕНО (недостаточно средств)`;
                        await ctx.editMessageText(newText, {
                            parse_mode: 'HTML',
                            reply_markup: { inline_keyboard: [] } // Убираем кнопки
                        });
                        await ctx.answerCbQuery(`❌ Заявка отменена: недостаточно средств у пользователя`);
                    } catch (editError) {
                        console.error('Ошибка при редактировании сообщения:', editError);
                    }
                    return;
                } else {
                    console.log(`✅ Баланс пользователя достаточен: ${balance} USDT`);
                }
            } else {
                console.log(`⭐ Пользователь ${userId} или чат ${chatId} в белом списке, проверка баланса пропущена`);
            }
            
            // Если баланс достаточен или пользователь в белом списке
            const newText = ctx.callbackQuery.message.text + `\n💰 <b>Установлена сумма:</b> ${amount} USDT`;
            const newButtons = Markup.inlineKeyboard([
                Markup.button.callback('👨‍💻 Взять в работу', `take_${appealId}`)
            ]);
            
            try {
                await ctx.editMessageText(newText, { 
                    parse_mode: 'HTML',
                    reply_markup: newButtons.reply_markup 
                });
                await ctx.answerCbQuery(`✅ Сумма услуги установлена: ${amount} USDT`);
            } catch (editErr) {
                console.error('Ошибка редактирования сообщения:', editErr);
                await ctx.answerCbQuery('⚠️ Ошибка обновления сообщения');
            }
        });
    });
});

// Обработка кнопки "Взять в работу"
bot.action(/^take_(\d+)$/, async (ctx) => {
    const appealId = ctx.match[1];
    console.log(`🔘 Кнопка "Взять в работу" для заявки ${appealId}`);
    
    try {
        // Обновляем статус заявки и устанавливаем время взятия в работу
        db.run(`UPDATE appeals SET status = 'in_progress', in_progress_at = datetime('now') WHERE id = ?`, [appealId], async (err) => {
            if (err) {
                console.error('❌ Ошибка обновления статуса:', err);
                await ctx.answerCbQuery('⚠️ Ошибка обновления статуса');
                return;
            }
            
            // Получаем данные заявки
            db.get(`SELECT * FROM appeals WHERE id = ?`, [appealId], async (err, row) => {
                if (err || !row) {
                    console.log('⚠️ Заявка не найдена после обновления');
                    await ctx.answerCbQuery('⚠️ Заявка не найдена');
                    return;
                }
                
                // Уведомляем пользователя
                const appealType = row.type === 'appeal' ? 'апелляция' : 
                                 row.type === 'ban' ? 'бан' : 
                                 row.type === 'service' ? 'услуга' : 'скан';
                let details;
                if (row.type === 'appeal') {
                    const data = JSON.parse(row.data);
                    details = `ордер ${data.orderNumber}`;
                } else {
                    details = `UID ${row.uid}`;
                }
                
                try {
                    const sentMsg = await bot.telegram.sendMessage(
                        row.original_chat_id,
                        `👨‍💻 Ваша заявка на ${appealType} (${details}) взята в работу администратором. Ожидайте решения.`,
                        { reply_to_message_id: row.original_message_id }
                    );
                    console.log(`✉️ Уведомление пользователю отправлено`);
                    
                    // Удаление сообщения через 1 час
                    setTimeout(async () => {
                        try {
                            await bot.telegram.deleteMessage(row.original_chat_id, sentMsg.message_id);
                            console.log(`🗑️ Сообщение о взятии в работу заявки ${appealId} удалено через 1 час`);
                        } catch (e) {
                            console.error(`❌ Не удалось удалить сообщение: ${e.message}`);
                        }
                    }, 3600000);
                } catch (userErr) {
                    console.error('❌ Ошибка уведомления пользователя:', userErr);
                }
                
                // Обновляем сообщение в канале
                try {
                    const statusText = `\n\n<b>Статус:</b> 🟡 В РАБОТЕ`;
                    const newButtons = Markup.inlineKeyboard([
                        Markup.button.callback('✅ Решена', `resolved_${appealId}`),
                        Markup.button.callback('❌ Не будет решена', `rejected_${appealId}`)
                    ]);
                    
                    await ctx.editMessageText(
                        `${ctx.callbackQuery.message.text}${statusText}`,
                        {
                            parse_mode: 'HTML',
                            reply_markup: newButtons.reply_markup
                        }
                    );
                    console.log('✏️ Сообщение в канале обновлено');
                    await ctx.answerCbQuery('✅ Заявка взята в работу');
                } catch (editErr) {
                    console.error('❌ Ошибка редактирования сообщения:', editErr);
                    await ctx.answerCbQuery('⚠️ Ошибка обновления сообщения');
                }
            });
        });
    } catch (err) {
        console.error('❌ Ошибка обработки кнопки "Взять в работу":', err);
        await ctx.answerCbQuery('⚠️ Ошибка обработки');
    }
});

// Обработка кнопок "Решена"/"Не будет решена"
bot.action(/^(resolved|rejected)_(\d+)$/, async (ctx) => {
    const action = ctx.match[1];
    const appealId = ctx.match[2];
    const isResolved = action === 'resolved';
    
    try {
        console.log(`🔘 Нажата кнопка: ${action} для заявки ${appealId}`);
        
        db.get(`SELECT * FROM appeals WHERE id = ?`, [appealId], async (err, row) => {
            if (err || !row) {
                console.log('⚠️ Заявка не найдена в БД');
                await ctx.answerCbQuery('⚠️ Заявка не найдена');
                return;
            }
            
            let actualChatId = migratedChats.get(row.original_chat_id) || row.original_chat_id;
            
            // Форматируем сообщение
            const hashtag = row.type === 'appeal' ? '#апелляция' : 
                           row.type === 'ban' ? '#бан' : 
                           row.type === 'service' ? '#услуга' : '#скан';
            let identifier;
            let responseText;
            if (row.type === 'appeal') {
                const data = JSON.parse(row.data);
                identifier = `ордер \`${data.orderNumber}\``;
                
                // Специальное сообщение для апелляций при решении
                if (isResolved) {
                    responseText = `✅ Ваша заявка "#апелляция (${data.orderNumber})" передана, ожидайте поддержку пожалуйста.`;
                } else {
                    responseText = `❌ Ваша заявка "${hashtag} (${identifier})" не будет решена, причины уточняйте.`;
                }
            } else {
                identifier = `UID \`${row.uid}\``;
                responseText = isResolved 
                    ? `✅ Ваша заявка "${hashtag} (${identifier})" решена, проверьте пожалуйста.` 
                    : `❌ Ваша заявка "${hashtag} (${identifier})" не будет решена, причины уточняйте.`;
            }
            
            try {
                await bot.telegram.sendMessage(
                    actualChatId,
                    responseText,
                    { 
                        reply_to_message_id: row.original_message_id,
                        parse_mode: 'Markdown'
                    }
                );
                console.log(`📩 Уведомление пользователю отправлено`);
            } catch (err) {
                if (err.response?.parameters?.migrate_to_chat_id) {
                    const newChatId = err.response.parameters.migrate_to_chat_id;
                    migratedChats.set(row.original_chat_id, newChatId);
                    
                    try {
                        await bot.telegram.sendMessage(
                            newChatId,
                            responseText,
                            { 
                                reply_to_message_id: row.original_message_id,
                                parse_mode: 'Markdown'
                            }
                        );
                    } catch (sendErr) {
                        console.error('❌ Ошибка уведомления в мигрировавшем чате:', sendErr);
                    }
                    
                    db.run(
                        `UPDATE appeals SET original_chat_id = ? WHERE id = ?`,
                        [newChatId.toString(), row.id] // Сохраняем как строку
                    );
                } else {
                    console.error('❌ Ошибка уведомления пользователя:', err);
                }
            }
            
            // Обновляем статус и время решения
            const newStatus = isResolved ? 'resolved' : 'rejected';
            if (isResolved) {
                db.run(`UPDATE appeals SET status = ?, resolved_at = datetime('now') WHERE id = ?`, [newStatus, row.id], (err) => {
                    if (err) console.error('❌ Ошибка обновления статуса:', err);
                    else console.log(`🔄 Статус заявки ${appealId} изменен на: ${newStatus}`);
                });
            } else {
                db.run(`UPDATE appeals SET status = ? WHERE id = ?`, [newStatus, row.id], (err) => {
                    if (err) console.error('❌ Ошибка обновления статуса:', err);
                    else console.log(`🔄 Статус заявки ${appealId} изменен на: ${newStatus}`);
                });
            }
            
            // Списание средств при успешном решении (только если не в белом списке)
            if (isResolved && row.amount > 0) {
                const isWhitelistedUser = isWhitelisted(row.user_id, row.original_chat_id);
                
                if (!isWhitelistedUser) {
                    try {
                        await updateUserBalance(row.user_id, -row.amount);
                        console.log(`💸 Списано ${row.amount} USDT с пользователя ${row.user_id}`);
                        
                        // Уведомление о списании
                        try {
                            await bot.telegram.sendMessage(
                                row.original_chat_id,
                                `ℹ️ С вашего баланса списано ${row.amount} USDT за услугу "${hashtag} (${identifier})"`,
                                { reply_to_message_id: row.original_message_id }
                            );
                        } catch (notifyErr) {
                            console.error('Ошибка уведомления о списании:', notifyErr);
                        }
                    } catch (updateErr) {
                        console.error('Ошибка списания средств:', updateErr);
                    }
                } else {
                    console.log(`⭐ Пользователь ${row.user_id} или чат ${row.original_chat_id} в белом списке, списание пропущено`);
                }
            }
            
            await ctx.answerCbQuery(isResolved ? '✅ Заявка решена' : '❌ Заявка отклонена');
            
            // Редактируем сообщение в канале
            try {
                await ctx.editMessageReplyMarkup(undefined);
                const statusHtml = isResolved 
                    ? `\n\n<b>Статус:</b> ✅ РЕШЕНА` 
                    : `\n\n<b>Статус:</b> ❌ ОТКЛОНЕНА`;
                
                await ctx.editMessageText(
                    `${ctx.callbackQuery.message.text}${statusHtml}`,
                    { parse_mode: 'HTML' }
                );
                console.log('✏️ Сообщение в канале обновлено');
            } catch (editErr) {
                console.error('❌ Ошибка редактирования сообщения:', editErr);
            }
        });
    } catch (err) {
        console.error('❌ Ошибка обработки кнопки:', err);
        await ctx.answerCbQuery('⚠️ Ошибка обработки');
    }
});

// Запуск бота
bot.launch()
    .then(() => console.log('🤖 Бот запущен'))
    .catch(err => {
        console.error('🚨 Ошибка запуска бота:', err);
        process.exit(1);
    });

console.log('⏱️ Запуск системы отчетов...');

// Функция для отправки отчетов
function startReportSystem() {
    console.log('🟢 Система отчетов запущена');
    
    // Отправляем первый отчет сразу после запуска
    setTimeout(() => {
        console.log('⏱️ Отправка первого отчета');
        sendPendingAppealsReport();
    }, 5000);  // Отправка через 5 секунд после запуска системы
    
    // Регулярные отчеты каждые 3 часа
    setInterval(() => {
        console.log('🔄 Регулярная отправка отчета');
        sendPendingAppealsReport();
    }, 12 * 60 * 60 * 1000);
    
    // Проверка заявок, которые в работе более 5 дней
    setInterval(() => {
        console.log('🔄 Проверка заявок в работе более 5 дней');
        checkStaleAppeals();
    }, 24 * 60 * 60 * 1000); // Каждые 24 часа
}

// Проверка заявок, которые в работе более 5 дней
async function checkStaleAppeals() {
    try {
        console.log('🔍 Поиск заявок в работе более 5 дней');
        const fiveDaysAgo = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString();
        
        db.all(`
            SELECT * FROM appeals 
            WHERE status = 'in_progress' 
            AND in_progress_at < ?
        `, [fiveDaysAgo], async (err, rows) => {
            if (err) {
                console.error('❌ Ошибка поиска заявок:', err);
                return;
            }
            
            console.log(`🔍 Найдено ${rows.length} заявок в работе более 5 дней`);
            
            for (const row of rows) {
                console.log(`⏳ Обработка заявки ${row.id} (в работе с ${row.in_progress_at})`);
                
                // Обновляем статус на "rejected"
                db.run(`UPDATE appeals SET status = 'rejected' WHERE id = ?`, [row.id]);
                
                // Уведомляем пользователя
                const appealType = row.type === 'appeal' ? 'апелляция' : 
                                 row.type === 'ban' ? 'бан' : 
                                 row.type === 'service' ? 'услуга' : 'скан';
                let details;
                if (row.type === 'appeal') {
                    const data = JSON.parse(row.data);
                    details = `ордер ${data.orderNumber}`;
                } else {
                    details = `UID ${row.uid}`;
                }
                
                try {
                    await bot.telegram.sendMessage(
                        row.original_chat_id,
                        `❌ Ваша заявка на ${appealType} (${details}) была автоматически отклонена, так как не была решена в течение 5 дней.`,
                        { reply_to_message_id: row.original_message_id }
                    );
                } catch (userErr) {
                    console.error('❌ Ошибка уведомления пользователя:', userErr);
                }
                
                // Обновляем сообщение в канале
                try {
                    const message = await bot.telegram.editMessageText(
                        actualChannelId,
                        row.channel_message_id,
                        null,
                        `${row.channel_message_text}\n\n<b>Статус:</b> ❌ ОТКЛОНЕНА (автоматически)`,
                        { parse_mode: 'HTML' }
                    );
                    console.log(`✏️ Сообщение в канале для заявки ${row.id} обновлено`);
                } catch (editErr) {
                    console.error('❌ Ошибка обновления сообщения в канале:', editErr);
                }
            }
        });
    } catch (err) {
        console.error('❌ Ошибка при проверке заявок:', err);
    }
}

// Запускаем систему отчетов после запуска бота
setTimeout(startReportSystem, 5000);

// Тестовое сообщение при запуске
setTimeout(async () => {
    try {
        console.log('📤 Отправка тестового сообщения в канал...');
        await sendToChannelWithMigration("🤖 Бот успешно запущен и готов к работе!", { 
            parse_mode: 'HTML' 
        });
        console.log('✅ Тестовое сообщение отправлено');
    } catch (err) {
        console.error('❌ Тестовое сообщение не отправлено:', err.message);
    }
}, 7000);

// Обработка необработанных ошибок
process.on('unhandledRejection', (reason, promise) => {
    console.error('⚠️ Необработанный rejection:', reason);
});

process.on('uncaughtException', (err) => {
    console.error('⚠️ Непойманное исключение:', err);
});

// Обработка завершения работы
process.once('SIGINT', () => {
    console.log('🛑 Получен SIGINT. Остановка бота...');
    bot.stop('SIGINT');
});

process.once('SIGTERM', () => {
    console.log('🛑 Получен SIGTERM. Остановка бота...');
    bot.stop('SIGTERM');
});

// Универсальная функция форматирования даты
function formatDateTime(date) {
    const pad = num => num.toString().padStart(2, '0');
    return `${pad(date.getDate())}.${pad(date.getMonth() + 1)}.${date.getFullYear()}, ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

// Функция для получения нерешенных заявок
function getPendingAppeals() {
    return new Promise((resolve, reject) => {
        console.log('🔍 Запрос нерешенных заявок из БД');
        db.all(`
            SELECT * 
            FROM appeals 
            WHERE status IN ('pending', 'in_progress')
            ORDER BY created_at ASC
        `, (err, rows) => {
            if (err) {
                console.error('❌ Ошибка при получении заявок:', err);
                return reject(err);
            }
            
            console.log(`📊 Найдено ${rows.length} нерешенных заявок`);
            
            const appeals = {
                appeal: [],
                ban: [],
                service: [],
                scan: []
            };
            
            rows.forEach(row => {
                try {
                    const data = JSON.parse(row.data);
                    const appealData = {
                        id: row.id,
                        uid: row.uid,
                        status: row.status,
                        amount: row.amount,
                        channel_message_id: row.channel_message_id
                    };
                    
                    if (row.type === 'appeal') {
                        appealData.orderNumber = data.orderNumber;
                        appeals.appeal.push(appealData);
                    } else if (row.type === 'ban') {
                        appeals.ban.push(appealData);
                    } else if (row.type === 'service') {
                        appeals.service.push(appealData);
                    } else if (row.type === 'scan') {
                        appeals.scan.push(appealData);
                    }
                } catch (e) {
                    console.error(`❌ Ошибка парсинга данных для заявки ${row.id}:`, e);
                }
            });
            
            console.log(`📋 Статистика: ${appeals.appeal.length} апелляций, ${appeals.ban.length} банов, ${appeals.service.length} услуг, ${appeals.scan.length} сканов`);
            resolve(appeals);
        });
    });
}

// Функция для получения статистики решенных заявок
function getResolvedStats() {
    return new Promise((resolve, reject) => {
        const now = Date.now();
        const oneDayAgo = new Date(now - 24 * 60 * 60 * 1000).toISOString().replace('T', ' ').substring(0, 19);
        console.log(`📊 Запрос статистики решенных заявок с ${oneDayAgo}`);

        db.get(`
            SELECT 
                SUM(CASE WHEN type = 'appeal' AND status = 'resolved' THEN 1 ELSE 0 END) as appeal_resolved,
                SUM(CASE WHEN type = 'ban' AND status = 'resolved' THEN 1 ELSE 0 END) as ban_resolved,
                SUM(CASE WHEN type = 'service' AND status = 'resolved' THEN 1 ELSE 0 END) as service_resolved,
                SUM(CASE WHEN type = 'scan' AND status = 'resolved' THEN 1 ELSE 0 END) as scan_resolved
            FROM appeals
            WHERE status = 'resolved' AND datetime(created_at) >= datetime(?)
        `, [oneDayAgo], (err, row) => {
            if (err) {
                console.error('❌ Ошибка при получении статистики:', err);
                return reject(err);
            }
            
            const stats = {
                appeal: row && row.appeal_resolved ? row.appeal_resolved : 0,
                ban: row && row.ban_resolved ? row.ban_resolved : 0,
                service: row && row.service_resolved ? row.service_resolved : 0,
                scan: row && row.scan_resolved ? row.scan_resolved : 0
            };
            
            console.log(`✅ Статистика: апелляций решено: ${stats.appeal}, банов решено: ${stats.ban}, услуг решено: ${stats.service}, сканов решено: ${stats.scan}`);
            resolve(stats);
        });
    });
}

// Форматирование отчета о нерешенных заявках
function formatPendingAppealsReport(appeals) {
    console.log('📝 Форматирование отчета в HTML');
    
    // Формируем ID канала для ссылки (убираем "-100" если есть)
    const channelIdForLink = actualChannelId.toString().replace('-100', '');
    
    let report = '';
    
    if (appeals.appeal.length > 0) {
        report += '<b>Апелляции:</b>\n';
        appeals.appeal.forEach(item => {
            const statusIcon = item.status === 'in_progress' ? '🟡' : '🔵';
            // Формируем ссылку на сообщение в канале, если известен ID сообщения
            const link = item.channel_message_id ? 
                `<a href="https://t.me/c/${channelIdForLink}/${item.channel_message_id}">${statusIcon}</a>` : 
                statusIcon;
            report += `${link} <code>${escapeHtml(item.orderNumber)}</code> - 🆔 <code>${escapeHtml(item.uid)}</code>\n`;
        });
    }
    
    if (appeals.ban.length > 0) {
        if (report) report += '\n';
        report += '<b>Баны:</b>\n';
        appeals.ban.forEach(item => {
            const statusIcon = item.status === 'in_progress' ? '🟡' : '🔵';
            // Формируем ссылку на сообщение в канале, если известен ID сообщения
            const link = item.channel_message_id ? 
                `<a href="https://t.me/c/${channelIdForLink}/${item.channel_message_id}">${statusIcon}</a>` : 
                statusIcon;
            report += `${link} 🆔 <code>${escapeHtml(item.uid)}</code>\n`;
        });
    }
    
    if (appeals.service.length > 0) {
        if (report) report += '\n';
        report += '<b>Услуги:</b>\n';
        appeals.service.forEach(item => {
            const statusIcon = item.status === 'in_progress' ? '🟡' : '🔵';
            // Формируем ссылку на сообщение в канале, если известен ID сообщения
            const link = item.channel_message_id ? 
                `<a href="https://t.me/c/${channelIdForLink}/${item.channel_message_id}">${statusIcon}</a>` : 
                statusIcon;
            const amountInfo = item.amount > 0 ? ` - 💰 ${item.amount} USDT` : '';
            report += `${link} 🆔 <code>${escapeHtml(item.uid)}</code>${amountInfo}\n`;
        });
    }
    
    if (appeals.scan.length > 0) {
        if (report) report += '\n';
        report += '<b>Сканы:</b>\n';
        appeals.scan.forEach(item => {
            const statusIcon = item.status === 'in_progress' ? '🟡' : '🔵';
            // Формируем ссылку на сообщение в канале, если известен ID сообщения
            const link = item.channel_message_id ? 
                `<a href="https://t.me/c/${channelIdForLink}/${item.channel_message_id}">${statusIcon}</a>` : 
                statusIcon;
            report += `${link} 🆔 <code>${escapeHtml(item.uid)}</code> - 💰 50 USDT\n`;
        });
    }
    
    return report.trim();
}

// Отправка отчета о нерешенных заявках
async function sendPendingAppealsReport() {
    console.log('🚀 Запуск отправки отчета');
    
    try {
        console.log('🔄 Получение заявок...');
        const pendingAppeals = await getPendingAppeals();
        console.log('📊 Получение статистики решенных за 24ч...');
        const resolvedStats = await getResolvedStats();
        
        const now = new Date();
        const header = `⏳ <b>Нерешенные заявки</b> (${escapeHtml(formatDateTime(now))}):\n\n`;
        let fullMessage = header;
        
        if (pendingAppeals.appeal.length === 0 && 
            pendingAppeals.ban.length === 0 && 
            pendingAppeals.service.length === 0 &&
            pendingAppeals.scan.length === 0) {
            fullMessage += "📭 Нет нерешенных заявок\n\n";
        } else {
            const report = formatPendingAppealsReport(pendingAppeals);
            fullMessage += report + '\n\n';
        }
        
        fullMessage += `<b>Статистика за 24ч:</b>\n` +
                       `✅ Апелляций решено: ${resolvedStats.appeal}\n` +
                       `✅ Банов решено: ${resolvedStats.ban}\n` +
                       `✅ Услуг решено: ${resolvedStats.service}\n` +
                       `✅ Сканов выполнено: ${resolvedStats.scan}`;
        
        console.log('📄 Сформированный отчет:');
        console.log(fullMessage);
        
        try {
            console.log('📤 Попытка отправки отчета...');
            await sendToChannelWithMigration(fullMessage, { 
                parse_mode: 'HTML',
                disable_web_page_preview: true 
            });
            console.log('✅ Отчет успешно отправлен');
        } catch (err) {
            console.error('❌ Критическая ошибка отправки отчета:', err);
        }
    } catch (err) {
        console.error('❌ Критическая ошибка формирования отчета:', err);
    }
}