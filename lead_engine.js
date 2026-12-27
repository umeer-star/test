const crypto = require('crypto');
const {
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    ChannelType,
    PermissionFlagsBits
} = require('discord.js');
const { getGuildConfig, saveDB, bumpStat } = require('./storage');

const activeQuotes = new Map();
const pendingWhaleTimers = new Map();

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

function createLockedQuote({ guildId, userId, qty, rates, discountPct = 0 }) {
    const quoteId = crypto.randomBytes(3).toString('hex').toUpperCase();
    const mult = 1 - discountPct / 100;

    const pkrInstant = Math.round(qty * rates.pkrInstant * mult);
    const pkrGamepass = Math.round(qty * rates.pkrGamepass * mult);
    const usdTotal = ((qty / 1000) * rates.usdPer1k * mult).toFixed(2);
    const gpPrice = Math.ceil(qty / 0.7);
    const expiresAt = Date.now() + 15 * 60 * 1000;

    const quote = {
        quoteId,
        guildId,
        userId,
        qty,
        pkrInstant,
        pkrGamepass,
        usdTotal,
        gpPrice,
        discountPct,
        expiresAt,
        openedTicket: false
    };

    activeQuotes.set(quoteId, quote);
    setTimeout(() => activeQuotes.delete(quoteId), 16 * 60 * 1000);
    return quote;
}

function cancelWhaleRadar(userId) {
    if (pendingWhaleTimers.has(userId)) {
        clearTimeout(pendingWhaleTimers.get(userId));
        pendingWhaleTimers.delete(userId);
    }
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
                `${message.author} asked about a high-value order in <#${message.channel.id}> and hasn't opened a ticket after 2 mins.`
            )
            .addFields(
                { name: 'Message', value: `\`\`\`${message.content.slice(0, 220)}\`\`\``, inline: false },
                { name: 'Detected Qty / Budget', value: `\`${aiResult.robuxQty || `${aiResult.budgetAmount} ${aiResult.budgetCurrency}` || 'Bulk'}\``, inline: true },
                { name: 'Account Age', value: `\`${accAgeDays} days\``, inline: true }
            )
            .setFooter({ text: `${cfg.brandName} • Whale Radar` })
            .setTimestamp();

        const row = new ActionRowBuilder().addComponents(
            new ButtonBuilder()
                .setLabel('Jump to Message')
                .setStyle(ButtonStyle.Link)
                .setURL(message.url)
        );

        await ch.send({
            content: cfg.staffRoleId ? `<@&${cfg.staffRoleId}>` : null,
            embeds: [embed],
            components: [row]
        }).catch(() => {});
    }, 2 * 60 * 1000);

    pendingWhaleTimers.set(message.author.id, timer);
}

async function openInstantQuoteTicket(interaction, quoteId) {
    const quote = activeQuotes.get(quoteId);
    if (!quote) {
        return interaction.reply({ content: '⏰ Yeh locked quote expire ho gaya hai — dobara rate pooch kar fresh quote lein.', ephemeral: true });
    }
    if (interaction.user.id !== quote.userId) {
        return interaction.reply({ content: '⚠️ Yeh locked quote kisi aur buyer ke liye generate hua tha.', ephemeral: true });
    }
    if (quote.openedTicket) {
        return interaction.reply({ content: '✅ Is quote ka ticket already open ho chuka hai!', ephemeral: true });
    }

    const { cfg } = getGuildConfig(interaction.guild.id);
    if (!cfg.ticketCategoryId) {
        return interaction.reply({ content: '⚠️ Admin ne abhi `/closer-setup` mein ticket category set nahi ki.', ephemeral: true });
    }

    cancelWhaleRadar(interaction.user.id);
    await interaction.deferReply({ ephemeral: true });

    quote.openedTicket = true;
    bumpStat(interaction.guild.id, 'ticketsOpened');

    const perms = [
        { id: interaction.guild.roles.everyone.id, deny: [PermissionFlagsBits.ViewChannel] },
        { id: interaction.user.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.AttachFiles] }
    ];
    if (cfg.staffRoleId) {
        perms.push({
            id: cfg.staffRoleId,
            allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.AttachFiles]
        });
    }

    const cleanUser = interaction.user.username.replace(/[^a-zA-Z0-9]/g, '').slice(0, 10) || 'buyer';
    const ticketCh = await interaction.guild.channels.create({
        name: `⚡・quote-${quote.qty}-${cleanUser}`,
        type: ChannelType.GuildText,
        parent: cfg.ticketCategoryId,
        topic: `${cfg.brandName} Locked Quote #${quote.quoteId} | Buyer: ${interaction.user.tag}`,
        permissionOverwrites: perms
    });

    const expUnix = Math.floor(quote.expiresAt / 1000);
    const card = new EmbedBuilder()
        .setColor(0xD4AF37)
        .setTitle(`🔒 Locked Quote Ticket • #${quote.quoteId}`)
        .setDescription(
            `Instant checkout ticket created directly from public chat!${quote.discountPct ? `\n🎁 **${quote.discountPct}% First-Order Discount Applied**` : ''}`
        )
        .addFields(
            { name: 'Quantity', value: `\`${quote.qty.toLocaleString('en-US')} R$\``, inline: true },
            { name: 'Instant (PKR)', value: `\`Rs. ${quote.pkrInstant.toLocaleString('en-US')}\``, inline: true },
            { name: 'Gamepass (PKR)', value: `\`Rs. ${quote.pkrGamepass.toLocaleString('en-US')}\`\n*(Set pass: \`${quote.gpPrice.toLocaleString('en-US')} R$\`)*`, inline: true },
            { name: 'International', value: `\`$${quote.usdTotal} USD\``, inline: true },
            { name: 'Rate Locked Until', value: `<t:${expUnix}:R>`, inline: true }
        )
        .setFooter({ text: 'Drop your Roblox username & payment method here — staff is on the way.' })
        .setTimestamp();

    const closeRow = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId('closer_close_ticket')
            .setLabel('Close Quote Ticket')
            .setStyle(ButtonStyle.Danger)
            .setEmoji('🔒')
    );

    await ticketCh.send({
        content: `${interaction.user} ${cfg.staffRoleId ? `<@&${cfg.staffRoleId}>` : ''}`,
        embeds: [card],
        components: [closeRow]
    });

    return interaction.editReply(`✅ **Instant Ticket Ready:** <#${ticketCh.id}> *(Rate locked for 15 mins)*`);
}

async function claimFirstBuyerCoupon(interaction, qty) {
    const { db, cfg } = getGuildConfig(interaction.guild.id);
    if (cfg.couponsUsed[interaction.user.id]) {
        return interaction.reply({ content: '⚠️ Aap apna 1-time starter discount coupon pehle claim kar chuke hain.', ephemeral: true });
    }

    cfg.couponsUsed[interaction.user.id] = Date.now();
    cfg.stats.couponsClaimed = (cfg.stats.couponsClaimed || 0) + 1;
    saveDB(db);

    const quote = createLockedQuote({
        guildId: interaction.guild.id,
        userId: interaction.user.id,
        qty: qty || 1000,
        rates: cfg.rates,
        discountPct: cfg.firstBuyerDiscountPct || 5
    });

    const expUnix = Math.floor(quote.expiresAt / 1000);
    const embed = new EmbedBuilder()
        .setColor(0x2ECC71)
        .setTitle(`🎁 ${quote.discountPct}% Starter Discount Unlocked!`)
        .setDescription(
            `Yeh discounted rate sirf **aapke liye** <t:${expUnix}:R> tak locked hai:\n\n` +
            `• **Quantity:** \`${quote.qty.toLocaleString('en-US')} R$\`\n` +
            `• **Discounted Instant (PKR):** \`Rs. ${quote.pkrInstant.toLocaleString('en-US')}\`\n` +
            `• **Discounted Gamepass (PKR):** \`Rs. ${quote.pkrGamepass.toLocaleString('en-US')}\`\n` +
            `• **International:** \`$${quote.usdTotal} USD\``
        );

    const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId(`closer_lock:${quote.quoteId}`)
            .setLabel('Open Discounted Ticket')
            .setStyle(ButtonStyle.Success)
            .setEmoji('⚡')
    );

    return interaction.reply({ embeds: [embed], components: [row], ephemeral: true });
}

module.exports = {
    computeReverseBudget,
    createLockedQuote,
    armWhaleRadar,
    cancelWhaleRadar,
    openInstantQuoteTicket,
    claimFirstBuyerCoupon
};
