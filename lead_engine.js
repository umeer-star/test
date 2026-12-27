const crypto = require('crypto');
const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const { getGuildConfig, saveDB, bumpStat } = require('./storage');

const recentQuotes = new Map();       // userId -> { guildId, quoteId, expiresAt }
const pendingWhaleTimers = new Map(); // userId -> Timeout

function getOrderChannelUrl(guildId, orderChannelId) {
    return orderChannelId ? `https://discord.com/channels/${guildId}/${orderChannelId}` : null;
}

function computeReverseBudget(budget, currency, rates) {
    if (currency === 'PKR') {
        return {
            instantQty: Math.floor(budget / rates.pkrInstant),
            gamepassQty: Math.floor(budget / rates.pkrGamepass)
        };
    }
    const qty = Math.floor((budget / rates.usdPer1k) * 1000);
    return { instantQty: qty, gamepassQty: qty };
}

function createQuoteRef({ guildId, userId, qty, rates, discountPct = 0 }) {
    const quoteId = crypto.randomBytes(3).toString('hex').toUpperCase();
    const mult = 1 - discountPct / 100;

    const pkrInstant = Math.round(qty * rates.pkrInstant * mult);
    const pkrGamepass = Math.round(qty * rates.pkrGamepass * mult);
    const usdTotal = ((qty / 1000) * rates.usdPer1k * mult).toFixed(2);
    const gpPrice = Math.ceil(qty / 0.7);
    const expiresAt = Date.now() + 15 * 60 * 1000;

    recentQuotes.set(userId, { guildId, quoteId, expiresAt });
    setTimeout(() => {
        const cur = recentQuotes.get(userId);
        if (cur && cur.quoteId === quoteId) recentQuotes.delete(userId);
    }, 15 * 60 * 1000);

    return { quoteId, qty, pkrInstant, pkrGamepass, usdTotal, gpPrice, discountPct, expiresAt };
}

function cancelWhaleRadar(userId) {
    if (pendingWhaleTimers.has(userId)) {
        clearTimeout(pendingWhaleTimers.get(userId));
        pendingWhaleTimers.delete(userId);
    }
}

// Passively detects when ATRIC v2.0 opens a ticket for a recently quoted buyer
function markUserConverted(guildId, userId) {
    const q = recentQuotes.get(userId);
    if (!q || q.guildId !== guildId) return false;
    recentQuotes.delete(userId);
    cancelWhaleRadar(userId);
    bumpStat(guildId, 'ticketsOpened');
    return true;
}

function armWhaleRadar({ client, message, aiResult, cfg }) {
    if (!aiResult.isWhale || !cfg.leadsChannelId) return;
    if (pendingWhaleTimers.has(message.author.id)) return;

    bumpStat(message.guild.id, 'whalesDetected');

    const timer = setTimeout(async () => {
        pendingWhaleTimers.delete(message.author.id);
        const ch = client.channels.cache.get(cfg.leadsChannelId);
        if (!ch) return;

        bumpStat(message.guild.id, 'whalesAlerted');

        const accAgeDays = Math.floor((Date.now() - message.author.createdTimestamp) / 86400000);
        const embed = new EmbedBuilder()
            .setColor(0xD4AF37)
            .setTitle('🐋 Unconverted High-Value Lead Alert')
            .setDescription(
                `${message.author} asked about a high-value order in <#${message.channel.id}> and hasn't opened an ATRIC ticket yet.`
            )
            .addFields(
                { name: 'Message', value: `\`\`\`${message.content.slice(0, 220)}\`\`\``, inline: false },
                { name: 'Detected Qty / Budget', value: `\`${aiResult.robuxQty || `${aiResult.budgetAmount} ${aiResult.budgetCurrency}` || 'Bulk'}\``, inline: true },
                { name: 'Account Age', value: `\`${accAgeDays} days\``, inline: true }
            )
            .setFooter({ text: `${cfg.brandName} • Whale Radar` })
            .setTimestamp();

        const row = new ActionRowBuilder().addComponents(
            new ButtonBuilder().setLabel('Jump to Message').setStyle(ButtonStyle.Link).setURL(message.url)
        );

        await ch.send({
            content: cfg.staffRoleId ? `<@&${cfg.staffRoleId}>` : null,
            embeds: [embed],
            components: [row]
        }).catch(() => {});
    }, 2 * 60 * 1000);

    pendingWhaleTimers.set(message.author.id, timer);
}

async function claimFirstBuyerCoupon(interaction, qty, client) {
    const { db, cfg } = getGuildConfig(interaction.guild.id);
    if (cfg.couponsUsed[interaction.user.id]) {
        return interaction.reply({ content: '⚠️ Aap apna 1-time starter discount code pehle claim kar chuke hain.', ephemeral: true });
    }

    const disc = cfg.firstBuyerDiscountPct || 5;
    const code = `ATRIC${disc}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;

    cfg.couponsUsed[interaction.user.id] = { code, claimedAt: Date.now() };
    cfg.stats.couponsClaimed = (cfg.stats.couponsClaimed || 0) + 1;
    saveDB(db);

    const quote = createQuoteRef({
        guildId: interaction.guild.id,
        userId: interaction.user.id,
        qty: qty || 1000,
        rates: cfg.rates,
        discountPct: disc
    });

    const expUnix = Math.floor(quote.expiresAt / 1000);
    const orderMention = cfg.orderChannelId ? `<#${cfg.orderChannelId}>` : 'the order channel';
    const orderUrl = getOrderChannelUrl(interaction.guild.id, cfg.orderChannelId);

    const embed = new EmbedBuilder()
        .setColor(0x2ECC71)
        .setTitle(`🎁 ${disc}% Starter Discount Unlocked!`)
        .setDescription(
            `**Your Code:** \`${code}\` *(Valid until <t:${expUnix}:R>)*\n\n` +
            `• **Quantity:** \`${quote.qty.toLocaleString('en-US')} R$\`\n` +
            `• **Discounted Instant (PKR):** \`Rs. ${quote.pkrInstant.toLocaleString('en-US')}\`\n` +
            `• **Discounted Gamepass (PKR):** \`Rs. ${quote.pkrGamepass.toLocaleString('en-US')}\`\n` +
            `• **International:** \`$${quote.usdTotal} USD\`\n\n` +
            `Open a ticket in ${orderMention} and paste **\`${code}\`** inside your ticket.`
        );

    const components = [];
    if (orderUrl) {
        components.push(
            new ActionRowBuilder().addComponents(
                new ButtonBuilder().setLabel('Go to #order').setStyle(ButtonStyle.Link).setURL(orderUrl).setEmoji('🛒')
            )
        );
    }

    // Silently log valid coupon to staff leads channel so staff can verify it inside ATRIC tickets
    if (cfg.leadsChannelId) {
        const ch = client.channels.cache.get(cfg.leadsChannelId);
        if (ch) {
            const logEmbed = new EmbedBuilder()
                .setColor(0x2ECC71)
                .setTitle('🎟️ Verified Starter Coupon Issued')
                .setDescription(`${interaction.user} claimed **\`${code}\`** (${disc}% off on ~${quote.qty} R$). Expires <t:${expUnix}:R>.`)
                .setTimestamp();
            ch.send({ embeds: [logEmbed] }).catch(() => {});
        }
    }

    return interaction.reply({ embeds: [embed], components, ephemeral: true });
}

module.exports = {
    getOrderChannelUrl,
    computeReverseBudget,
    createQuoteRef,
    armWhaleRadar,
    markUserConverted,
    claimFirstBuyerCoupon
};
