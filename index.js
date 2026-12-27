require('dotenv').config();
const {
    Client,
    Events,
    GatewayIntentBits,
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    ChannelType,
    PermissionFlagsBits,
    SlashCommandBuilder,
    ActivityType
} = require('discord.js');

const { getGuildConfig, saveDB, bumpStat } = require('./storage');
const { analyzeBuyerMessage } = require('./ai_brain');
const {
    getOrderChannelUrl,
    computeReverseBudget,
    createQuoteRef,
    armWhaleRadar,
    markUserConverted,
    claimFirstBuyerCoupon
} = require('./lead_engine');

const COLOR_GOLD = 0xD4AF37;
const COLOR_DARK = 0x111214;

const userCooldowns = new Map();
const channelCooldowns = new Map();

const client = new Client({
    intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent
    ]
});

// ======================================================
// ⚡ ADMIN SLASH COMMANDS (Zero Overlap with ATRIC v2.0)
// ======================================================
const commands = [
    new SlashCommandBuilder()
        .setName('closer-setup')
        .setDescription('Silent Sales Closer ko apne #order ticket panel se connect karein')
        .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
        .addChannelOption(o => o.setName('order-channel').setDescription('Aapka #order channel jahan ATRIC ka ticket panel laga hai').addChannelTypes(ChannelType.GuildText).setRequired(true))
        .addRoleOption(o => o.setName('staff-role').setDescription('Staff role (staff chat ignore hogi + whale alerts milenge)').setRequired(true))
        .addChannelOption(o => o.setName('leads-channel').setDescription('Private staff channel for Whale Alerts & Coupon Verification').addChannelTypes(ChannelType.GuildText))
        .addChannelOption(o => o.setName('vouches-channel').setDescription('Public vouches channel').addChannelTypes(ChannelType.GuildText))
        .addStringOption(o => o.setName('brand-name').setDescription('Store brand name (default: ATRIC STUDIO)'))
        .addIntegerOption(o => o.setName('ghost-delete-sec').setDescription('Public reply kitne sec baad auto-delete ho (0 = off, default 180)').setMinValue(0).setMaxValue(3600)),

    new SlashCommandBuilder()
        .setName('closer-rates')
        .setDescription('Live Robux rates, whale threshold aur starter discount update karein')
        .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
        .addNumberOption(o => o.setName('pkr-instant').setDescription('PKR per 1 Robux (Instant / Roblox Plus)').setMinValue(0.1).setRequired(true))
        .addNumberOption(o => o.setName('pkr-gamepass').setDescription('PKR per 1 Robux (Gamepass Tax Covered)').setMinValue(0.1).setRequired(true))
        .addNumberOption(o => o.setName('usd-per-1k').setDescription('USD per 1,000 Robux (International)').setMinValue(0.5).setRequired(true))
        .addIntegerOption(o => o.setName('whale-min-robux').setDescription('Whale Radar trigger quantity (default: 5000)').setMinValue(500))
        .addIntegerOption(o => o.setName('starter-discount').setDescription('1-time objection coupon % (default: 5, 0 = off)').setMinValue(0).setMaxValue(25)),

    new SlashCommandBuilder()
        .setName('closer-watch')
        .setDescription('Manage karein kin public channels mein bot silently listen karega')
        .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
        .addSubcommand(s => s.setName('add').setDescription('Public chat channel ko watch list mein add karein')
            .addChannelOption(o => o.setName('channel').setDescription('Text channel (e.g. #general)').addChannelTypes(ChannelType.GuildText).setRequired(true)))
        .addSubcommand(s => s.setName('remove').setDescription('Channel ko watch list se hatayein')
            .addChannelOption(o => o.setName('channel').setDescription('Text channel').addChannelTypes(ChannelType.GuildText).setRequired(true)))
        .addSubcommand(s => s.setName('list').setDescription('Sab watched channels dekhein')),

    new SlashCommandBuilder()
        .setName('closer-stats')
        .setDescription('Sales Closer Funnel, Whales & Conversion ROI dekhein')
        .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),

    new SlashCommandBuilder()
        .setName('closer-toggle')
        .setDescription('Silent Sales Closer ko ON ya OFF karein')
        .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
        .addBooleanOption(o => o.setName('enabled').setDescription('True = ON, False = OFF').setRequired(true))
];

// ======================================================
// 🎨 RESPONSE BUILDERS (Direct Redirect to #order)
// ======================================================
function buildOrderRow(guildId, cfg, { showPay = true, showGuide = true, extraBtn = null } = {}) {
    const row = new ActionRowBuilder();
    const orderUrl = getOrderChannelUrl(guildId, cfg.orderChannelId);

    if (orderUrl) {
        row.addComponents(
            new ButtonBuilder()
                .setLabel('Order in #order')
                .setStyle(ButtonStyle.Link)
                .setURL(orderUrl)
                .setEmoji('🛒')
        );
    }
    if (extraBtn) row.addComponents(extraBtn);
    if (showPay) {
        row.addComponents(
            new ButtonBuilder().setCustomId('closer_pay_info').setLabel('Payments').setStyle(ButtonStyle.Secondary).setEmoji('💳')
        );
    }
    if (showGuide) {
        row.addComponents(
            new ButtonBuilder().setCustomId('closer_gp_guide').setLabel('Gamepass Guide').setStyle(ButtonStyle.Secondary).setEmoji('🎮')
        );
    }
    return row.components.length ? [row] : [];
}

function buildReplyPayload(ai, message, cfg) {
    const orderMention = cfg.orderChannelId ? `<#${cfg.orderChannelId}>` : 'our order channel';

    if (ai.intent === 'price_qty' || ai.intent === 'bulk_whale') {
        const qty = ai.robuxQty || 1000;
        const quote = createQuoteRef({
            guildId: message.guild.id,
            userId: message.author.id,
            qty,
            rates: cfg.rates
        });

        const embed = new EmbedBuilder()
            .setColor(COLOR_GOLD)
            .setTitle(`⚡ Quick Quote — ${qty.toLocaleString('en-US')} Robux`)
            .setDescription(
                `${ai.shortHook}\n\n` +
                `• **Instant (0% Tax):** \`Rs. ${quote.pkrInstant.toLocaleString('en-US')}\`\n` +
                `• **Gamepass (Tax Covered):** \`Rs. ${quote.pkrGamepass.toLocaleString('en-US')}\` *(Pass: \`${quote.gpPrice.toLocaleString('en-US')} R$\`)*\n` +
                `• **International:** \`$${quote.usdTotal} USD\`\n\n` +
                `Ready to buy? Open a ticket in ${orderMention} below.`
            )
            .setFooter({ text: `${cfg.brandName} • Quote Ref #${quote.quoteId}` });

        return { embeds: [embed], components: buildOrderRow(message.guild.id, cfg, { showPay: true, showGuide: true }) };
    }

    if (ai.intent === 'budget_reverse' && ai.budgetAmount) {
        const cur = ai.budgetCurrency || 'PKR';
        const calc = computeReverseBudget(ai.budgetAmount, cur, cfg.rates);
        const primaryQty = Math.max(calc.instantQty, 10);
        createQuoteRef({
            guildId: message.guild.id,
            userId: message.author.id,
            qty: primaryQty,
            rates: cfg.rates
        });

        const embed = new EmbedBuilder()
            .setColor(COLOR_GOLD)
            .setTitle(`💰 Budget Calculator — ${ai.budgetAmount.toLocaleString('en-US')} ${cur}`)
            .setDescription(
                `${ai.shortHook}\n\n` +
                `• **Instant Delivery:** \`~${calc.instantQty.toLocaleString('en-US')} R$\` *(0% Tax)*\n` +
                `• **Gamepass (Tax Covered):** \`~${calc.gamepassQty.toLocaleString('en-US')} R$\`\n\n` +
                `Head over to ${orderMention} to place your order.`
            )
            .setFooter({ text: `${cfg.brandName} • Reverse Budget Engine` });

        return { embeds: [embed], components: buildOrderRow(message.guild.id, cfg, { showPay: true, showGuide: false }) };
    }

    if (ai.intent === 'objection_price') {
        const qty = ai.robuxQty || 1000;
        const embed = new EmbedBuilder()
            .setColor(COLOR_GOLD)
            .setTitle('💡 Best-Value Option + Starter Offer')
            .setDescription(
                `${ai.shortHook}\n\n` +
                `• **Want lower rates?** Pick **Gamepass (Tax Covered)** at \`Rs. ${cfg.rates.pkrGamepass}/R$\` instead of Instant.\n` +
                `• **Safe & Verified:** Clean stock, fast delivery, zero risk.\n` +
                (cfg.firstBuyerDiscountPct > 0
                    ? `• **First-Time Buyer?** Claim a **1-time ${cfg.firstBuyerDiscountPct}% coupon code** to use inside ${orderMention}.`
                    : `Open a ticket in ${orderMention} whenever you're ready.`)
            )
            .setFooter({ text: `${cfg.brandName} • Smart Checkout` });

        const couponBtn = cfg.firstBuyerDiscountPct > 0
            ? new ButtonBuilder().setCustomId(`closer_coupon:${qty}`).setLabel(`Claim ${cfg.firstBuyerDiscountPct}% Code`).setStyle(ButtonStyle.Success).setEmoji('🎁')
            : null;

        return { embeds: [embed], components: buildOrderRow(message.guild.id, cfg, { showPay: false, showGuide: false, extraBtn: couponBtn }) };
    }

    if (ai.intent === 'payment') {
        const embed = new EmbedBuilder()
            .setColor(COLOR_GOLD)
            .setTitle('💳 Accepted Payment Methods')
            .setDescription(
                `${ai.shortHook}\n\n` +
                `**🇵🇰 Local Pakistan:** EasyPaisa • JazzCash • SadaPay • NayaPay\n` +
                `**🌍 International:** Binance Pay • USDT (TRC-20) • LTC • BTC • SOL\n\n` +
                `Open a ticket in ${orderMention} to get verified payment details.`
            )
            .setFooter({ text: `${cfg.brandName} • Safe Checkout` });

        return { embeds: [embed], components: buildOrderRow(message.guild.id, cfg, { showPay: false, showGuide: true }) };
    }

    if (ai.intent === 'gamepass_help') {
        const embed = new EmbedBuilder()
            .setColor(COLOR_DARK)
            .setTitle('🎮 How to Make a Gamepass (30 Seconds)')
            .setDescription(
                `${ai.shortHook}\n\n` +
                `1. Open **create.roblox.com** -> **Creations** -> apni default place click karein.\n` +
                `2. Left menu mein **Passes** -> **Create a Pass** click karein.\n` +
                `3. Pass open karke **Sales** tab -> **Item for Sale** ON karein.\n` +
                `4. Exact price set karke **Save Changes** dabayein.\n\n` +
                `*Tax Covered formula: \`Robux ÷ 0.7\` (e.g. 1,000 R$ = 1,429 R$ pass).*\n` +
                `Ready? Order in ${orderMention}.`
            )
            .setFooter({ text: `${cfg.brandName} • Buyer Guide` });

        return { embeds: [embed], components: buildOrderRow(message.guild.id, cfg, { showPay: true, showGuide: false }) };
    }

    if (ai.intent === 'trust_check') {
        const vouchMention = cfg.vouchesChannelId ? `<#${cfg.vouchesChannelId}>` : 'our vouches channel';
        const embed = new EmbedBuilder()
            .setColor(COLOR_GOLD)
            .setTitle(`🛡️ 100% Verified & Legit — ${cfg.brandName}`)
            .setDescription(
                `${ai.shortHook}\n\n` +
                `• **Live Proofs:** Check real buyer proofs in ${vouchMention}.\n` +
                `• **Fast Delivery:** Instant orders typically complete within **5–30 mins**.\n` +
                `• **Safety Rule:** Never pay anyone in DMs — always open a ticket in ${orderMention}.`
            )
            .setFooter({ text: `${cfg.brandName} • Verified Store` });

        return { embeds: [embed], components: buildOrderRow(message.guild.id, cfg, { showPay: false, showGuide: false }) };
    }

    return null;
}

// ======================================================
// 👀 SILENT PUBLIC-CHAT LISTENER (Never touches tickets or #order)
// ======================================================
client.on(Events.MessageCreate, async (message) => {
    if (!message.guild || message.author.bot) return;

    const { cfg } = getGuildConfig(message.guild.id);
    if (!cfg.enabled) return;

    // Hard isolation: kabhi #order, #vouches, #leads ya ATRIC tickets mein trigger na ho
    const blockedIds = [cfg.orderChannelId, cfg.vouchesChannelId, cfg.leadsChannelId].filter(Boolean);
    if (blockedIds.includes(message.channel.id)) return;
    if (/^(🛒|👑|ticket-)/i.test(message.channel.name)) return;
    if (!cfg.watchChannels.includes(message.channel.id)) return;

    // Staff & Admins ignored
    if (
        message.member?.permissions.has(PermissionFlagsBits.Administrator) ||
        (cfg.staffRoleId && message.member?.roles.cache.has(cfg.staffRoleId))
    ) {
        return;
    }

    const now = Date.now();
    if (now < (userCooldowns.get(message.author.id) || 0)) return;
    if (now < (channelCooldowns.get(message.channel.id) || 0)) return;

    const ai = await analyzeBuyerMessage(message.content, cfg);
    if (!ai) return;

    if (ai.source === 'gemini') bumpStat(message.guild.id, 'aiCalls');

    const payload = buildReplyPayload(ai, message, cfg);
    if (!payload) return;

    userCooldowns.set(message.author.id, now + (cfg.userCooldownSec || 45) * 1000);
    channelCooldowns.set(message.channel.id, now + (cfg.channelCooldownSec || 12) * 1000);
    bumpStat(message.guild.id, 'quotesSent');

    armWhaleRadar({ client, message, aiResult: ai, cfg });

    try {
        const sent = await message.reply({
            ...payload,
            allowedMentions: { repliedUser: true }
        });

        if (cfg.ghostDeleteSec > 0) {
            setTimeout(() => sent.delete().catch(() => {}), cfg.ghostDeleteSec * 1000);
        }
    } catch (err) {
        console.error('Reply error:', err.message);
    }
});

// ======================================================
// 🔄 PASSIVE ATRIC TICKET DETECTION (Cancels Whale Alert & Tracks ROI)
// ======================================================
client.on(Events.ChannelCreate, (channel) => {
    if (!channel.guild || channel.type !== ChannelType.GuildText) return;
    for (const [userId] of channel.permissionOverwrites.cache) {
        if (markUserConverted(channel.guild.id, userId)) break;
    }
});

// ======================================================
// 🚀 INTERACTIONS (Admin Slash Commands + Ephemeral Info Buttons)
// ======================================================
client.on(Events.InteractionCreate, async (interaction) => {
    if (!interaction.guild) return;

    try {
        if (interaction.isChatInputCommand()) {
            const { db, cfg } = getGuildConfig(interaction.guild.id);
            const cmd = interaction.commandName;

            if (cmd === 'closer-setup') {
                cfg.orderChannelId = interaction.options.getChannel('order-channel').id;
                cfg.staffRoleId = interaction.options.getRole('staff-role').id;
                const leads = interaction.options.getChannel('leads-channel');
                const vouches = interaction.options.getChannel('vouches-channel');
                const brand = interaction.options.getString('brand-name');
                const ghostSec = interaction.options.getInteger('ghost-delete-sec');

                if (leads) cfg.leadsChannelId = leads.id;
                if (vouches) cfg.vouchesChannelId = vouches.id;
                if (brand) cfg.brandName = brand;
                if (ghostSec !== null) cfg.ghostDeleteSec = ghostSec;

                // Ensure #order / #vouches / #leads are never in watchChannels
                const protectedIds = [cfg.orderChannelId, cfg.vouchesChannelId, cfg.leadsChannelId].filter(Boolean);
                cfg.watchChannels = cfg.watchChannels.filter(id => !protectedIds.includes(id));
                saveDB(db);

                return interaction.reply({
                    content:
                        `✅ **${cfg.brandName} Sales Closer Connected to ATRIC!**\n` +
                        `• **Order Panel Channel:** <#${cfg.orderChannelId}> *(All buyers redirect here)*\n` +
                        `• **Staff Role:** <@&${cfg.staffRoleId}>\n` +
                        `• **Whale & Coupon Alerts:** ${cfg.leadsChannelId ? `<#${cfg.leadsChannelId}>` : 'Not set'}\n` +
                        `• **Ghost-Clean Auto-Delete:** \`${cfg.ghostDeleteSec}s\`\n` +
                        `*Ab \`/closer-watch add #general\` chala kar public chat enable karo!*`,
                    ephemeral: true
                });
            }

            if (cmd === 'closer-rates') {
                cfg.rates.pkrInstant = interaction.options.getNumber('pkr-instant');
                cfg.rates.pkrGamepass = interaction.options.getNumber('pkr-gamepass');
                cfg.rates.usdPer1k = interaction.options.getNumber('usd-per-1k');
                const whaleMin = interaction.options.getInteger('whale-min-robux');
                const disc = interaction.options.getInteger('starter-discount');

                if (whaleMin !== null) cfg.whaleMinRobux = whaleMin;
                if (disc !== null) cfg.firstBuyerDiscountPct = disc;
                saveDB(db);

                return interaction.reply({
                    content:
                        `✅ **Rates Updated!**\n` +
                        `• **Instant:** \`Rs. ${cfg.rates.pkrInstant}/R$\`\n` +
                        `• **Gamepass:** \`Rs. ${cfg.rates.pkrGamepass}/R$\`\n` +
                        `• **International:** \`$${cfg.rates.usdPer1k}/1k\`\n` +
                        `• **Whale Radar:** \`${cfg.whaleMinRobux}+ R$\` | **Starter Coupon:** \`${cfg.firstBuyerDiscountPct}%\``,
                    ephemeral: true
                });
            }

            if (cmd === 'closer-watch') {
                const sub = interaction.options.getSubcommand();
                if (sub === 'add') {
                    const ch = interaction.options.getChannel('channel');
                    if ([cfg.orderChannelId, cfg.vouchesChannelId, cfg.leadsChannelId].includes(ch.id)) {
                        return interaction.reply({ content: '⛔ Order, Vouches, ya Leads channel ko watch list mein add nahi kar sakte (ATRIC se conflict bachane ke liye).', ephemeral: true });
                    }
                    if (!cfg.watchChannels.includes(ch.id)) cfg.watchChannels.push(ch.id);
                    saveDB(db);
                    return interaction.reply({ content: `👀 Watching ${ch} silently!`, ephemeral: true });
                }
                if (sub === 'remove') {
                    const ch = interaction.options.getChannel('channel');
                    cfg.watchChannels = cfg.watchChannels.filter(id => id !== ch.id);
                    saveDB(db);
                    return interaction.reply({ content: `🚫 Removed ${ch} from watch list.`, ephemeral: true });
                }
                if (sub === 'list') {
                    const list = cfg.watchChannels.length
                        ? cfg.watchChannels.map(id => `• <#${id}>`).join('\n')
                        : 'Koi channel watched nahi hai. `/closer-watch add` use karein.';
                    return interaction.reply({ content: `**👀 Watched Channels:**\n${list}`, ephemeral: true });
                }
            }

            if (cmd === 'closer-toggle') {
                cfg.enabled = interaction.options.getBoolean('enabled');
                saveDB(db);
                return interaction.reply({
                    content: cfg.enabled ? '🟢 **Sales Closer is now ACTIVE.**' : '🔴 **Sales Closer is PAUSED.**',
                    ephemeral: true
                });
            }

            if (cmd === 'closer-stats') {
                const s = cfg.stats;
                const convRate = s.quotesSent > 0 ? ((s.ticketsOpened / s.quotesSent) * 100).toFixed(1) : '0.0';
                const embed = new EmbedBuilder()
                    .setColor(COLOR_GOLD)
                    .setTitle(`📊 ${cfg.brandName} • Closer Conversion Funnel`)
                    .addFields(
                        { name: 'Quotes Sent', value: `\`${s.quotesSent}\``, inline: true },
                        { name: 'ATRIC Tickets Opened', value: `\`${s.ticketsOpened}\``, inline: true },
                        { name: 'Conversion Rate', value: `\`${convRate}%\``, inline: true },
                        { name: '🐋 Whales Caught', value: `\`${s.whalesDetected}\` *(Alerted: ${s.whalesAlerted})*`, inline: true },
                        { name: '🎁 Coupons Issued', value: `\`${s.couponsClaimed}\``, inline: true },
                        { name: '🧠 Gemini AI Calls', value: `\`${s.aiCalls}\``, inline: true },
                        { name: 'Order Redirect', value: cfg.orderChannelId ? `<#${cfg.orderChannelId}>` : 'Not set', inline: true },
                        { name: 'Status', value: cfg.enabled ? '🟢 Active' : '🔴 Paused', inline: true }
                    )
                    .setTimestamp();
                return interaction.reply({ embeds: [embed], ephemeral: true });
            }
        }

        if (interaction.isButton()) {
            const cid = interaction.customId;
            bumpStat(interaction.guild.id, 'buttonClicks');

            if (cid.startsWith('closer_coupon:')) {
                const qty = parseInt(cid.split(':')[1], 10) || 1000;
                return claimFirstBuyerCoupon(interaction, qty, client);
            }

            if (cid === 'closer_pay_info') {
                const { cfg } = getGuildConfig(interaction.guild.id);
                const orderMention = cfg.orderChannelId ? `<#${cfg.orderChannelId}>` : 'the order channel';
                const embed = new EmbedBuilder()
                    .setColor(COLOR_GOLD)
                    .setTitle('💳 Accepted Payment Methods')
                    .setDescription(
                        `**🇵🇰 Local Pakistan:** EasyPaisa • JazzCash • SadaPay • NayaPay\n` +
                        `**🌍 International:** Binance Pay • USDT (TRC-20) • LTC • BTC • SOL\n\n` +
                        `*Verified account numbers ${orderMention} mein ticket kholne ke baad milte hain.*`
                    )
                    .setFooter({ text: cfg.brandName });
                return interaction.reply({ embeds: [embed], ephemeral: true });
            }

            if (cid === 'closer_gp_guide') {
                const embed = new EmbedBuilder()
                    .setColor(COLOR_DARK)
                    .setTitle('🎮 Quick Gamepass Guide')
                    .setDescription(
                        `1. **create.roblox.com** -> **Creations** -> apni default place select karein.\n` +
                        `2. **Passes** -> **Create a Pass**.\n` +
                        `3. **Sales** tab -> **Item for Sale** ON -> exact price lagayein -> **Save**.\n` +
                        `*Tax Covered: \`Robux ÷ 0.7\` (e.g. 1,000 R$ = 1,429 R$).*`
                    );
                return interaction.reply({ embeds: [embed], ephemeral: true });
            }
        }
    } catch (err) {
        console.error('Interaction error:', err);
        if (interaction.isRepliable() && !interaction.replied && !interaction.deferred) {
            await interaction.reply({ content: '⚠️ Kuch error aa gaya, dobara try karein.', ephemeral: true }).catch(() => {});
        }
    }
});

client.once(Events.ClientReady, async (c) => {
    console.log(`✅ ATRIC Silent Sales Closer v2.1 Online: ${c.user.tag}`);
    c.user.setActivity('Live Quotes & Deals', { type: ActivityType.Watching });
    try {
        await c.application.commands.set(commands.map(cmd => cmd.toJSON()));
        console.log(`✅ ${commands.length} Admin Slash Commands registered!`);
    } catch (err) {
        console.error('Slash registration error:', err);
    }
});

process.on('unhandledRejection', err => console.error('Unhandled Rejection:', err));
process.on('uncaughtException', err => console.error('Uncaught Exception:', err));

client.login(process.env.DISCORD_TOKEN || process.env.CLOSER_TOKEN || process.env.TOKEN);
