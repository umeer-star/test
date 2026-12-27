const fs = require('fs');
const path = require('path');

const DB_PATH = path.join(__dirname, 'data', 'closer_db.json');

function ensureDB() {
    const dir = path.dirname(DB_PATH);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    if (!fs.existsSync(DB_PATH)) fs.writeFileSync(DB_PATH, JSON.stringify({ guilds: {} }, null, 2));
}

function loadDB() {
    ensureDB();
    try {
        return JSON.parse(fs.readFileSync(DB_PATH, 'utf8'));
    } catch {
        return { guilds: {} };
    }
}

function saveDB(db) {
    ensureDB();
    fs.writeFileSync(DB_PATH, JSON.stringify(db, null, 2));
}

function getGuildConfig(guildId) {
    const db = loadDB();
    if (!db.guilds[guildId]) {
        db.guilds[guildId] = {
            enabled: true,
            brandName: 'ATRIC STUDIO',
            ticketCategoryId: null,
            staffRoleId: null,
            leadsChannelId: null,
            vouchesChannelId: null,
            ticketPanelUrl: null,
            watchChannels: [],
            ghostDeleteSec: 180,
            userCooldownSec: 45,
            channelCooldownSec: 12,
            firstBuyerDiscountPct: 5,
            whaleMinRobux: 5000,
            rates: {
                pkrInstant: 2.20,
                pkrGamepass: 1.95,
                usdPer1k: 7.50
            },
            couponsUsed: {},
            stats: {
                aiCalls: 0,
                quotesSent: 0,
                buttonClicks: 0,
                ticketsOpened: 0,
                whalesDetected: 0,
                whalesAlerted: 0,
                couponsClaimed: 0
            }
        };
        saveDB(db);
    }
    return { db, cfg: db.guilds[guildId] };
}

function bumpStat(guildId, key, amount = 1) {
    const { db, cfg } = getGuildConfig(guildId);
    cfg.stats[key] = (cfg.stats[key] || 0) + amount;
    saveDB(db);
}

module.exports = { loadDB, saveDB, getGuildConfig, bumpStat };
