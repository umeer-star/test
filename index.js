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
    computeReverseBudget,
    createLockedQuote,
    armWhaleRadar,
    openInstantQuoteTicket,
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
// ⚡ ADMIN SLASH COMMANDS
// ======================================================
const commands = [
    new SlashCommandBuilder()
        .setName('closer-setup')
        .setDescription('Silent Sales Closer ki core settings configure karein')
        .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
        .addChannelOption(o => o.setName('ticket-category').setDescription('Category jahan 1-click quote tickets khulein').addChannelTypes(ChannelType.GuildCategory).setRequired(true))
        .addRoleOption(o => o.setName('staff-role').setDescription('Staff role (staff chat ignore hogi + whale alerts milenge)').setRequired(true))
        .addChannelOption(o => o.setName('leads-channel').setDescription('Private staff channel for Whale Drop-Off Alerts').addChannelTypes(ChannelType.GuildText))
        .addChannelOption(o => o.setName('vouches-channel').setDescription('Public vouches channel').addChannelTypes(ChannelType.GuildText))
        .addStringOption(o => o.setName('ticket-panel-url').setDescription('ATRIC ticket panel channel ka direct URL (optional)'))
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
        .setDescription('Manage karein kin channels mein bot silently listen karega')
        .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
        .addSubcommand(s => s.setName('add').setDescription('Channel ko watch list mein add karein')
            .addChannelOption(o => o.setName('channel').setDescription('Text channel').addChannelTypes(ChannelType.GuildText).setRequired(true)))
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
// 🎨 RESPONSE BUILDERS
// ======================================================
function buildReplyPayload(ai, message, cfg) {
    const row = new ActionRowBuilder();

    if (ai.intent === 'price_qty' || ai.intent === 'bulk_whale') {
        const qty = ai.robuxQty || 1000;
        const quote = createLockedQuote({
            guildId: message.guild.id,
            userId: message.author.id,
            qty,
            rates: cfg.rates
        });

        const expUnix = Math.floor(quote.expiresAt / 1000);
        const embed = new EmbedBuilder()
            .setColor(COLOR_GOLD)
            .setTitle(`⚡ Locked Quote — ${qty.toLocaleString('en-US')} Robux`)
            .setDescription(
                `${ai.shortHook}\n\n` +
                `• **Instant (0% Tax):** \`Rs. ${quote.pkrInstant.toLocaleString('en-US')}\`\n` +
                `• **Gamepass (Tax Covered):** \`Rs. ${quote.pkrGamepass.toLocaleString('en-US')}\` *(Pass: \`${quote.gpPrice.toLocaleString('en-US')} R$\`)*\n` +
                `• **International:** \`$${quote.usdTotal} USD\`\n` +
                `• **Rate Valid Until:** <t:${expUnix}:R>`
            )
            .setFooter({ text: `${cfg.brandName} • Quote #${quote.quoteId}` });

        row.addComponents(
            new ButtonBuilder().setCustomId(`closer_lock:${quote.quoteId}`).setLabel('Lock Rate & Open Ticket').setStyle(ButtonStyle.Success).setEmoji('⚡'),
            new ButtonBuilder().setCustomId('closer_pay_info').setLabel('Payments').setStyle(ButtonStyle.Secondary).setEmoji('💳'),
            new ButtonBuilder().setCustomId('closer_gp_guide').setLabel('Gamepass Guide').setStyle(ButtonStyle.Secondary).setEmoji('🎮')
        );

        return { embeds: [embed], components: [row] };
    }

    if (ai.intent === 'budget_reverse' && ai.budgetAmount) {
        const cur = ai.budgetCurrency || 'PKR';
        const calc = computeReverseBudget(ai.budgetAmount, cur, cfg.rates);
        const primaryQty = Math.max(calc.instantQty, 10);
        const quote = createLockedQuote({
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
                `Ready to lock this budget? Click below to open a pre-filled ticket.`
            )
            .setFooter({ text: `${cfg.brandName} • Reverse Budget Engine` });

        row.addComponents(
            new ButtonBuilder().setCustomId(`closer_lock:${quote.quoteId}`).setLabel('Order This Budget').setStyle(ButtonStyle.Success).setEmoji('⚡'),
            new ButtonBuilder().setCustomId('closer_pay_info').setLabel('Payments').setStyle(ButtonStyle.Secondary).setEmoji('💳')
        );

        return { embeds: [embed], components: [row] };
    }

    if (ai.intent === 'objection_price') {
        const qty = ai.robuxQty || 1000;
        const embed = new EmbedBuilder()
            .setColor(COLOR_GOLD)
            .setTitle('💡 Why Our Rates Are Worth It + Starter Offer')
            .setDescription(
                `${ai.shortHook}\n\n` +
                `• **Zero Risk & Instant Stock:** Clean funds, no revoked passes, fast delivery.\n` +
                `• **Want cheaper?** Choose **Gamepass (Tax Covered)** at \`Rs. ${cfg.rates.pkrGamepass}/R$\` instead of Instant.\n` +
                (cfg.firstBuyerDiscountPct > 0
                    ? `• **First-Time Buyer?** Claim a **1-time ${cfg.firstBuyerDiscountPct}% discount** locked for 15 minutes below.`
                    : '')
            )
            .setFooter({ text: `${cfg.brandName} • Smart Checkout` });

        if (cfg.firstBuyerDiscountPct > 0) {
            row.addComponents(
                new ButtonBuilder().setCustomId(`closer_coupon:${qty}`).setLabel(`Claim ${cfg.firstBuyerDiscountPct}% Discount`).setStyle(ButtonStyle.Success).setEmoji('🎁')
            );
        }
        if (cfg.ticketPanelUrl) {
            row.addComponents(
                new ButtonBuilder().setLabel('Open Ticket Panel').setStyle(ButtonStyle.Link).setURL(cfg.ticketPanelUrl).setEmoji('🛒')
            );
        }
        return { embeds: [embed], components: row.components.length ? [row] : [] };
    }

    if (ai.intent === 'payment') {
        const embed = new EmbedBuilder()
            .setColor(COLOR_GOLD)
            .setTitle('💳 Accepted Payment Methods')
            .setDescription(
                `${ai.shortHook}\n\n` +
                `**🇵🇰 Local Pakistan:** EasyPaisa • JazzCash • SadaPay • NayaPay\n` +
                `**🌍 International:** Binance Pay • USDT (TRC-20) • LTC • BTC • SOL\n\n` +
                `*Account numbers sirf verified official tickets ke andar milte hain.*`
            )
            .setFooter({ text: `${cfg.brandName} • Safe Checkout` });

        if (cfg.ticketPanelUrl) {
            row.addComponents(new ButtonBuilder().setLabel('Order Now').setStyle(ButtonStyle.Link).setURL(cfg.ticketPanelUrl).setEmoji('🛒'));
        }
        row.addComponents(new ButtonBuilder().setCustomId('closer_gp_guide').setLabel('Gamepass Guide').setStyle(ButtonStyle.Secondary).setEmoji('🎮'));
        return { embeds: [embed], components: [row] };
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
                `*Tax Covered formula: \`Robux ÷ 0.7\` (e.g. 1,000 R$ = 1,429 R$ pass).*`
            )
            .setFooter({ text: `${cfg.brandName} • Buyer Guide` });

        if (cfg.ticketPanelUrl) {
            row.addComponents(new ButtonBuilder().setLabel('Ready to Order').setStyle(ButtonStyle.Link).setURL(cfg.ticketPanelUrl).setEmoji('🛒'));
        }
        return { embeds: [embed], components: row.components.length ? [row] : [] };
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
                `• **Safety Rule:** Never pay anyone in DMs — always deal inside official tickets.`
            )
            .setFooter({ text: `${cfg.brandName} • Verified Store` });

        if (cfg.ticketPanelUrl) {
            row.addComponents(new ButtonBuilder().setLabel('Open Official Ticket').setStyle(ButtonStyle.Link).setURL(cfg.ticketPanelUrl).setEmoji('🛒'));
        }
        return { embeds: [embed], components: row.components.length ? [row] : [] };
    }

    return null;
}

// ======================================================
// 👀 SILENT MESSAGE LISTENER
// ======================================================
client.on(Events.MessageCreate, async (message) => {
    if (!message.guild || message.author.bot) return;

    const { cfg } = getGuildConfig(message.guild.id);
    if (!cfg.enabled) return;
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

    // Arm Whale Drop-Off Radar (2 min timer)
    armWhaleRadar({ client, message, aiResult: ai, cfg });

    try {
        const sent = await message.reply({
            ...payload,
            allowedMentions: { repliedUser: true }
        });

        // Ghost-Clean Mode: public chat saaf rakhne ke liye auto-delete
        if (cfg.ghostDeleteSec > 0) {
            setTimeout(() => sent.delete().catch(() => {}), cfg.ghostDeleteSec * 1000);
        }
    } catch (err) {
        console.error('Reply error:', err.message);
    }
});

// ======================================================
// 🚀 INTERACTIONS (Slash Commands + Buttons)
// ======================================================
client.on(Events.InteractionCreate, async (interaction) => {
    if (!interaction.guild) return;

    try {
        if (interaction.isChatInputCommand()) {
            const { db, cfg } = getGuildConfig(interaction.guild.id);
            const cmd = interaction.commandName;

            if (cmd === 'closer-setup') {
                cfg.ticketCategoryId = interaction.options.getChannel('ticket-category').id;
                cfg.staffRoleId = interaction.options.getRole('staff-role').id;
                const leads = interaction.options.getChannel('leads-channel');
                const vouches = interaction.options.getChannel('vouches-channel');
                const panelUrl = interaction.options.getString('ticket-panel-url');
                const brand = interaction.options.getString('brand-name');
                const ghostSec = interaction.options.getInteger('ghost-delete-sec');

                if (leads) cfg.leadsChannelId = leads.id;
                if (vouches) cfg.vouchesChannelId = vouches.id;
                if (panelUrl) cfg.ticketPanelUrl = panelUrl;
                if (brand) cfg.brandName = brand;
                if (ghostSec !== null) cfg.ghostDeleteSec = ghostSec;
                saveDB(db);

                return interaction.reply({
                    content:
                        `✅ **${cfg.brandName} Sales Closer Configured!**\n` +
                        `• **Quote Ticket Category:** <#${cfg.ticketCategoryId}>\n` +
                        `• **Staff Role:** <@&${cfg.staffRoleId}>\n` +
                        `• **Whale Leads Channel:** ${cfg.leadsChannelId ? `<#${cfg.leadsChannelId}>` : 'Not set'}\n` +
                        `• **Ghost-Clean Auto-Delete:** \`${cfg.ghostDeleteSec}s\`\n` +
                        `*Ab \`/closer-watch add\` se #general ya #prices add kar do!*`,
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
                        { name: 'Quotes Triggered', value: `\`${s.quotesSent}\``, inline: true },
                        { name: 'Button Clicks', value: `\`${s.buttonClicks}\``, inline: true },
                        { name: 'Tickets Opened', value: `\`${s.ticketsOpened}\``, inline: true },
                        { name: 'Conversion Rate', value: `\`${convRate}%\``, inline: true },
                        { name: '🐋 Whales Caught', value: `\`${s.whalesDetected}\` *(Alerted: ${s.whalesAlerted})*`, inline: true },
                        { name: '🎁 Coupons Claimed', value: `\`${s.couponsClaimed}\``, inline: true },
                        { name: '🧠 Gemini AI Calls', value: `\`${s.aiCalls}\``, inline: true },
                        { name: 'Status', value: cfg.enabled ? '🟢 Active' : '🔴 Paused', inline: true }
                    )
                    .setTimestamp();
                return interaction.reply({ embeds: [embed], ephemeral: true });
            }
        }

        if (interaction.isButton()) {
            const cid = interaction.customId;
            bumpStat(interaction.guild.id, 'buttonClicks');

            if (cid.startsWith('closer_lock:')) {
                const quoteId = cid.split(':')[1];
                return openInstantQuoteTicket(interaction, quoteId);
            }

            if (cid.startsWith('closer_coupon:')) {
                const qty = parseInt(cid.split(':')[1], 10) || 1000;
                return claimFirstBuyerCoupon(interaction, qty);
            }

            if (cid === 'closer_pay_info') {
                const { cfg } = getGuildConfig(interaction.guild.id);
                const embed = new EmbedBuilder()
                    .setColor(COLOR_GOLD)
                    .setTitle('💳 Accepted Payment Methods')
                    .setDescription(
                        `**🇵🇰 Local Pakistan:** EasyPaisa • JazzCash • SadaPay • NayaPay\n` +
                        `**🌍 International:** Binance Pay • USDT (TRC-20) • LTC • BTC • SOL\n\n` +
                        `*Verified details ticket khulne ke baad milti hain.*`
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

            if (cid === 'closer_close_ticket') {
                const { cfg } = getGuildConfig(interaction.guild.id);
                const isStaff = interaction.member.permissions.has(PermissionFlagsBits.Administrator) ||
                    (cfg.staffRoleId && interaction.member.roles.cache.has(cfg.staffRoleId));
                if (!isStaff) {
                    return interaction.reply({ content: '⛔ Sirf Staff yeh ticket close kar sakta hai.', ephemeral: true });
                }
                await interaction.reply('🔒 Ticket 5 seconds mein delete ho raha hai...');
                setTimeout(() => interaction.channel.delete().catch(() => {}), 5000);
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
    console.log(`✅ ATRIC Silent Sales Closer v2.0 Online: ${c.user.tag}`);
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
