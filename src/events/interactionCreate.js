const { Events, ChannelType, PermissionFlagsBits, AttachmentBuilder, ModalBuilder, TextInputBuilder, TextInputStyle, ActionRowBuilder, EmbedBuilder, ButtonBuilder, ButtonStyle, StringSelectMenuBuilder, StringSelectMenuOptionBuilder } = require('discord.js');
const Product = require('../models/Product');
const Ticket = require('../models/Ticket');
const Order = require('../models/Order');
const CopayEligibility = require('../models/CopayEligibility');
const ReviewStats = require('../models/ReviewStats');
const RobuxPackage = require('../models/RobuxPackage');
const settingsService = require('../services/settingsService');
const logger = require('../utils/logger');
const noblox = require('noblox.js');
const crypto = require('crypto');
const axios = require('axios');
const { getRobloxUserInfo } = require('../services/robloxService');
const {
    PAYMENT_NOTICE_TITLE,
    PAYMENT_NOTICE,
    BULK_PAYMENT_METHODS
} = require('../services/ticketPaymentNoticeService');
const { getStoreSetting, buildDashboardMessage } = require('../services/storeService');
const activeClosures = new Set();
const ticketArchiveTimers = new Map();
const fs = require('fs');
const path = require('path');
const TICKET_ARCHIVE_DESTINATION_ID = '1587059843619885076';
const DELIVERY_FOLLOW_UP_DELAY_MS = 2 * 60 * 1000;

async function createQrAttachment() {
    const configService = require('../services/configService');
    const { AttachmentBuilder } = require('discord.js');
    try {
        const qrisData = await configService.getQrisData();
        if (qrisData && qrisData.buffer) {
            return new AttachmentBuilder(qrisData.buffer, {
                name: `qris_${Date.now()}${qrisData.extension || '.jpg'}`
            });
        }
    } catch (e) {
        logger.warn('[createQrAttachment] Failed to load QRIS from DB:', e.message);
    }

    const qrPath = path.join(__dirname, '../../Public', 'LyraPayment.jpg');
    if (!fs.existsSync(qrPath)) throw new Error('QR payment asset tidak ditemukan di folder Public.');
    return new AttachmentBuilder(qrPath, {
        name: `qris_${Date.now()}${path.extname(qrPath)}`
    });
}

function buildRobloxHeadshotUrl(userId) {
    return `https://www.roblox.com/headshot-thumbnail/image?userId=${encodeURIComponent(userId)}&width=420&height=420&format=png`;
}

async function resolveRobloxAvatarUrl(username, userId) {
    if (userId) return buildRobloxHeadshotUrl(userId);

    const userInfo = await getRobloxUserInfo(username);
    if (userInfo.success) {
        return userInfo.avatarUrl || buildRobloxHeadshotUrl(userInfo.id);
    }

    logger.warn(
        '[InteractionCreate] Could not resolve Roblox avatar for ticket:',
        userInfo.error || 'Avatar URL unavailable'
    );
    return null;
}

function isImageAttachment(attachment) {
    if (!attachment) return false;
    if (attachment.contentType?.startsWith('image/')) return true;
    return /\.(png|jpe?g|webp|gif)$/i.test(attachment.name || attachment.url || '');
}

function buildReviewPanel(orderId) {
    const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`vouch_star_1_${orderId}`).setLabel('⭐').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId(`vouch_star_2_${orderId}`).setLabel('⭐⭐').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId(`vouch_star_3_${orderId}`).setLabel('⭐⭐⭐').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId(`vouch_star_4_${orderId}`).setLabel('⭐⭐⭐⭐').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId(`vouch_star_5_${orderId}`).setLabel('⭐⭐⭐⭐⭐').setStyle(ButtonStyle.Secondary)
    );
    const embed = new EmbedBuilder()
        .setTitle('⭐ Berikan Penilaian')
        .setDescription('Bagaimana pengalaman Anda berbelanja di LyraBlox?\n\nSilakan berikan rating Anda di bawah ini! 💖')
        .setColor('#ffd700');
    return { embeds: [embed], components: [row] };
}

function buildOrderAgainPanel() {
    const embed = new EmbedBuilder()
        .setTitle('🛍️ Mau Order Lagi?')
        .setDescription(
            'Pesanan Anda sudah selesai. Pilih kategori di bawah untuk memulai pesanan berikutnya.\n\n' +
            'Pesanan baru akan dibuat di **ticket terpisah** agar pembayaran dan riwayat pesanan selesai tidak tercampur. ' +
            'Ticket ini akan diarsipkan otomatis dalam **2 menit**.'
        )
        .setColor('#6366f1')
        .setTimestamp();
    const mainRow = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('vilog_order_now').setLabel('Robux Via Login').setStyle(ButtonStyle.Primary),
        new ButtonBuilder().setCustomId('visend_order_now').setLabel('Robux Via Send').setStyle(ButtonStyle.Primary),
        new ButtonBuilder().setCustomId('gig_order_global').setLabel('GIG Global').setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId('gig_order_indo').setLabel('GIG Indo').setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId('copay_order_now').setLabel('Community Payout').setStyle(ButtonStyle.Secondary)
    );
    const additionalRow = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('btn_mm_order').setLabel('MM / Rekber').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId('btn_limited_order').setLabel('Limited Item').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId('order_again_dismiss').setLabel('Tidak, terima kasih').setStyle(ButtonStyle.Danger)
    );
    return { embeds: [embed], components: [mainRow, additionalRow] };
}

function escapeHtml(value) {
    return String(value || '').replace(/[&<>"']/g, character => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;'
    })[character]);
}

async function buildTicketPermissionOverwrites(ticket, guild, archived) {
    const roleIds = await Promise.all([
        settingsService.get('staff_role_id'),
        settingsService.get('admin_role_id'),
        settingsService.get('owner_role_id')
    ]);
    const permissionOverwrites = [
        { id: guild.roles.everyone.id, deny: ['ViewChannel', 'SendMessages', 'ReadMessageHistory'] },
        { id: guild.client.user.id, allow: ['ViewChannel', 'SendMessages', 'ReadMessageHistory', 'ManageChannels'] }
    ];
    const memberPermissions = ['ViewChannel', 'ReadMessageHistory'];
    if (!archived) memberPermissions.push('SendMessages');

    if (ticket.ownerId) {
        permissionOverwrites.push({ id: ticket.ownerId, allow: memberPermissions });
    }

    for (const roleId of new Set(roleIds.filter(Boolean))) {
        if (roleId === guild.roles.everyone.id || !guild.roles.cache.has(roleId)) {
            logger.warn(`[Ticket Archive] Skipping invalid configured staff role ${roleId}.`);
            continue;
        }
        permissionOverwrites.push({
            id: roleId,
            allow: archived ? ['ViewChannel', 'ReadMessageHistory'] : ['ViewChannel', 'SendMessages', 'ReadMessageHistory'],
            ...(archived ? { deny: ['SendMessages'] } : {})
        });
    }
    return permissionOverwrites;
}

async function buildTicketTranscript(channel) {
    const messages = [];
    const attachments = [];
    let before;

    while (true) {
        const batch = await channel.messages.fetch({ limit: 100, ...(before ? { before } : {}) });
        if (batch.size === 0) break;

        const batchMessages = [...batch.values()];
        messages.push(...batchMessages);
        const oldestMessage = batchMessages.reduce((oldest, message) =>
            !oldest || message.createdTimestamp < oldest.createdTimestamp ? message : oldest, null);
        if (batch.size < 100 || !oldestMessage || before === oldestMessage.id) break;
        before = oldestMessage.id;
    }

    messages.sort((a, b) => a.createdTimestamp - b.createdTimestamp);
    let totalAttachmentBytes = 0;
    const messageHtml = [];
    for (const message of messages) {
        const embedText = message.embeds.flatMap(embed => [
            embed.title,
            embed.description,
            ...(embed.fields || []).flatMap(field => [field.name, field.value])
        ]).filter(Boolean).join('\n');
        const content = [message.content, embedText].filter(Boolean).join('\n\n');
        const attachmentHtml = [];
        let attachmentIndex = 0;
        for (const attachment of message.attachments.values()) {
            const parsedUrl = new URL(attachment.url);
            if (!['cdn.discordapp.com', 'media.discordapp.net'].includes(parsedUrl.hostname)) {
                throw new Error(`Attachment ${attachment.name || attachment.id} bukan berasal dari Discord CDN.`);
            }
            const response = await axios.get(parsedUrl.href, {
                responseType: 'arraybuffer',
                timeout: 20000,
                maxContentLength: 25 * 1024 * 1024
            });
            const buffer = Buffer.from(response.data);
            totalAttachmentBytes += buffer.length;
            if (totalAttachmentBytes > 50 * 1024 * 1024) {
                throw new Error('Total attachment transcript melebihi 50 MB.');
            }
            const safeFileName = `${message.id}-${attachmentIndex++}-${attachment.name || 'attachment'}`
                .replace(/[^a-zA-Z0-9._-]/g, '_')
                .slice(0, 100);
            const isImage = attachment.contentType?.startsWith('image/')
                || /\.(png|jpe?g|gif|webp|bmp)$/i.test(attachment.name || '');
            attachments.push({ name: safeFileName, buffer, isImage });
            attachmentHtml.push(isImage
                ? `<li><a data-archive-href="${safeFileName}">${escapeHtml(attachment.name || 'Gambar')}</a><br><img data-archive-src="${safeFileName}" alt="${escapeHtml(attachment.name || 'Gambar')}"></li>`
                : `<li><a data-archive-href="${safeFileName}">${escapeHtml(attachment.name || safeFileName)}</a></li>`);
        }

        messageHtml.push(`<article><header><strong>${escapeHtml(message.author.tag)}</strong> <time>${new Date(message.createdTimestamp).toISOString()}</time></header><pre>${escapeHtml(content)}</pre>${attachmentHtml.length ? `<ul>${attachmentHtml.join('')}</ul>` : ''}</article>`);
    }

    const html = `<!doctype html><html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Ticket ${escapeHtml(channel.name)} transcript</title><style>body{font:14px system-ui,sans-serif;max-width:900px;margin:2rem auto;padding:0 1rem;background:#111827;color:#e5e7eb}article{padding:1rem;margin:1rem 0;background:#1f2937;border-radius:8px}header{color:#93c5fd}time{color:#9ca3af;font-size:.85em}pre{white-space:pre-wrap;overflow-wrap:anywhere;font:inherit}a{color:#60a5fa}img{display:block;max-width:100%;height:auto;margin:.5rem 0}</style></head><body><h1>Transcript: ${escapeHtml(channel.name)}</h1><p>Channel ID: ${escapeHtml(channel.id)}</p>${messageHtml.join('\n')}</body></html>`;
    return { html: Buffer.from(html, 'utf8'), attachments };
}

function attachTranscriptMediaUrls(htmlBuffer, uploadedMessages) {
    let html = htmlBuffer.toString('utf8');
    for (const message of uploadedMessages) {
        for (const attachment of message.attachments.values()) {
            const safeName = escapeHtml(attachment.name);
            const safeUrl = escapeHtml(attachment.url);
            html = html
                .replaceAll(`data-archive-href="${safeName}"`, `href="${safeUrl}"`)
                .replaceAll(`data-archive-src="${safeName}"`, `src="${safeUrl}"`);
        }
    }
    return Buffer.from(html, 'utf8');
}

async function uploadTranscriptAttachments(channel, ticketName, attachments) {
    const oversizedFile = attachments.find(file => file.buffer.length > 8 * 1024 * 1024);
    if (oversizedFile) {
        throw new Error(`Lampiran ${oversizedFile.name} melebihi batas ukuran upload aman 8 MB.`);
    }

    let batch = [];
    let batchSize = 0;
    const maxBatchSize = 8 * 1024 * 1024;
    const uploadedMessages = [];
    const uploadBatch = async () => {
        if (!batch.length) return;
        const message = await channel.send({
            content: `Lampiran transcript ticket **${ticketName}**`,
            files: batch.map(file => new AttachmentBuilder(file.buffer, { name: file.name }))
        });
        uploadedMessages.push(message);
        batch = [];
        batchSize = 0;
    };

    try {
        for (const file of attachments) {
            if (batch.length >= 10 || batchSize + file.buffer.length > maxBatchSize) {
                await uploadBatch();
            }
            batch.push(file);
            batchSize += file.buffer.length;
        }
        await uploadBatch();
    } catch (error) {
        await Promise.all(uploadedMessages.map(message => message.delete().catch(cleanupError => {
            logger.error('[Ticket Archive] Failed to remove partial transcript attachments:', cleanupError);
        })));
        throw error;
    }
    return uploadedMessages;
}

async function removeUploadedTranscriptAttachments(messages) {
    await Promise.all(messages.map(message => message.delete().catch(error => {
        logger.error('[Ticket Archive] Failed to remove orphaned transcript attachments:', error);
    })));
}

async function archiveTicketChannel(channel, guild) {
    const ticket = await Ticket.findOne({ ticketId: channel.id });
    if (!ticket) throw new Error('Ticket tidak ditemukan di database.');

    const archiveDestination = await guild.channels.fetch(TICKET_ARCHIVE_DESTINATION_ID).catch(error => {
        throw new Error(`Gagal mengambil tujuan arsip ${TICKET_ARCHIVE_DESTINATION_ID}: ${error.message}`);
    });
    const isArchiveCategory = archiveDestination.type === ChannelType.GuildCategory;
    const isArchiveLogChannel = [
        ChannelType.GuildText,
        ChannelType.GuildAnnouncement
    ].includes(archiveDestination.type);
    if (!isArchiveCategory && !isArchiveLogChannel) {
        throw new Error(`Channel ${TICKET_ARCHIVE_DESTINATION_ID} harus berupa kategori atau channel teks.`);
    }

    const closeOutcome = ticket.closeOutcome || 'cancelled';
    const originalParentId = ticket.originalParentId || channel.parentId || null;
    const permissionOverwrites = await buildTicketPermissionOverwrites(ticket, guild, true);

    if (isArchiveCategory) {
        if (!channel.name.endsWith(' (ARSIP)')) {
            await channel.setName(`${channel.name} (ARSIP)`.slice(0, 100));
        }
        await channel.permissionOverwrites.set(permissionOverwrites);
        if (channel.parentId !== archiveDestination.id) {
            await channel.setParent(archiveDestination.id, { lockPermissions: false });
        }

        await Ticket.findOneAndUpdate(
            { ticketId: channel.id },
            {
                status: 'closed',
                closeOutcome,
                closedAt: new Date(),
                archivedAt: new Date(),
                scheduledArchiveAt: null,
                archiveAttempts: 0,
                originalParentId
            }
        );
        await channel.send({
            embeds: [new EmbedBuilder()
                .setTitle(closeOutcome === 'success' ? '✅ Ticket Selesai — Arsip' : '❌ Ticket Dibatalkan — Arsip')
                .setDescription('Ticket dipindahkan ke kategori arsip dalam mode read-only. Riwayat chat tetap tersimpan.')
                .addFields({
                    name: 'Status Ticket',
                    value: closeOutcome === 'success' ? '✅ Sukses — pesanan selesai diproses' : '❌ Dibatalkan',
                    inline: true
                })
                .setColor(closeOutcome === 'success' ? '#00ff00' : '#ff0000')],
            components: [new ActionRowBuilder().addComponents(
                new ButtonBuilder()
                    .setCustomId('ticket_reopen')
                    .setLabel('Buka Kembali Ticket')
                    .setEmoji('🔓')
                    .setStyle(ButtonStyle.Primary)
            )]
        });
        return;
    }

    const everyonePermissions = archiveDestination.permissionsFor(guild.roles.everyone);
    if (!everyonePermissions || everyonePermissions.has(PermissionFlagsBits.ViewChannel)) {
        await restoreTicketAfterArchiveFailure(ticket);
        throw new Error('Channel log harus privat; batasi View Channel untuk @everyone sebelum mengunggah transcript.');
    }
    const [staffRoleId, adminRoleId, ownerRoleId] = await Promise.all([
        settingsService.get('staff_role_id'),
        settingsService.get('admin_role_id'),
        settingsService.get('owner_role_id')
    ]);
    const staffRoleIds = new Set([staffRoleId, adminRoleId, ownerRoleId].filter(Boolean));
    const botRoleIds = new Set(guild.members.me?.roles.cache.keys() || []);
    const nonStaffViewer = guild.roles.cache.find(role =>
        role.id !== guild.roles.everyone.id &&
        !staffRoleIds.has(role.id) &&
        !botRoleIds.has(role.id) &&
        !role.permissions.has(PermissionFlagsBits.Administrator) &&
        archiveDestination.permissionsFor(role)?.has(PermissionFlagsBits.ViewChannel)
    );
    if (nonStaffViewer) {
        await restoreTicketAfterArchiveFailure(ticket);
        throw new Error(`Channel log dapat dilihat role non-staff "${nonStaffViewer.name}". Batasi akses transcript hanya untuk staff.`);
    }

    await channel.permissionOverwrites.set(permissionOverwrites);
    let transcript;
    let logMessage;
    let attachmentMessages = [];
    try {
        transcript = await buildTicketTranscript(channel);
        attachmentMessages = await uploadTranscriptAttachments(archiveDestination, channel.name, transcript.attachments);
        const transcriptHtml = attachTranscriptMediaUrls(transcript.html, attachmentMessages);
        logMessage = await archiveDestination.send({
            embeds: [new EmbedBuilder()
                .setTitle(closeOutcome === 'success' ? '✅ Ticket Selesai' : '❌ Ticket Dibatalkan')
                .setDescription(`Transcript ticket **${channel.name}** tersimpan sebagai lampiran.`)
                .addFields(
                    { name: 'Status', value: closeOutcome === 'success' ? '✅ Sukses' : '❌ Dibatalkan', inline: true },
                    { name: 'Pemilik ID', value: ticket.ownerId, inline: true },
                    { name: 'Produk', value: ticket.productName || '-', inline: true },
                    { name: 'Order ID', value: ticket.orderId ? `\`${ticket.orderId}\`` : '-', inline: true }
                )
                .setColor(closeOutcome === 'success' ? '#00ff00' : '#ff0000')
                .setTimestamp()],
            files: [new AttachmentBuilder(transcriptHtml, { name: `ticket-${channel.id}-transcript.html` })],
            allowedMentions: { users: [] }
        });
    } catch (error) {
        await removeUploadedTranscriptAttachments(attachmentMessages);
        try {
            await channel.permissionOverwrites.set(await buildTicketPermissionOverwrites(ticket, guild, false));
            await restoreTicketAfterArchiveFailure(ticket);
        } catch (restoreError) {
            logger.error('[Ticket Archive] Failed to restore ticket after transcript logging failed:', restoreError);
        }
        throw new Error(`Transcript/log gagal dibuat; channel ticket lama dipertahankan. ${error.message}`);
    }

    await Ticket.findOneAndUpdate(
        { ticketId: channel.id },
        {
            status: 'closed',
            closeOutcome,
            closedAt: new Date(),
            archivedAt: new Date(),
            scheduledArchiveAt: null,
            archiveAttempts: 0,
            originalParentId,
            archiveLogChannelId: archiveDestination.id,
            archiveLogMessageId: logMessage.id
        }
    );
    await channel.delete('Ticket transcript saved to the staff ticket log').catch(error => {
        throw new Error(`Transcript tersimpan, tetapi channel ticket lama gagal dihapus: ${error.message}`);
    });
}

async function restoreTicketAfterArchiveFailure(ticket) {
    const scheduledDeliveryArchive = ticket.closeOutcome === 'success' && ticket.scheduledArchiveAt;
    await Ticket.findOneAndUpdate(
        { ticketId: ticket.ticketId },
        scheduledDeliveryArchive
            ? {
                status: 'closed',
                closeOutcome: 'success',
                closedAt: ticket.closedAt || new Date(),
                archivedAt: null
            }
            : { status: 'open', closeOutcome: null, closedAt: null, archivedAt: null }
    );
}

function reportTicketArchiveFailure(interaction, context, error) {
    logger.error(`[Ticket Archive] ${context}`, error);
    const detail = error?.message || String(error);
    if (!interaction) return;
    interaction.followUp({
        content: `⚠️ Ticket gagal diarsipkan: ${detail.slice(0, 1700)}`,
        ephemeral: true
    }).catch(followUpError => {
        logger.error('[Ticket Archive] Failed to notify the user about the archive failure:', followUpError);
    });
}

function scheduleTicketArchive(channel, guild, scheduledAt, interaction = null) {
    const ticketId = channel.id;
    const previousTimer = ticketArchiveTimers.get(ticketId);
    if (previousTimer) clearTimeout(previousTimer);

    const delay = Math.min(Math.max(new Date(scheduledAt).getTime() - Date.now(), 0), 2147483647);
    const timer = setTimeout(async () => {
        ticketArchiveTimers.delete(ticketId);
        try {
            const ticket = await Ticket.findOne({
                ticketId,
                status: 'closed',
                closeOutcome: 'success',
                archivedAt: null
            });
            if (!ticket) return;
            await archiveTicketChannel(channel, guild);
        } catch (error) {
            reportTicketArchiveFailure(interaction, `Failed to archive delivered ticket ${ticketId}:`, error);
            const retryAt = new Date(Date.now() + 60 * 1000);
            const updatedTicket = await Ticket.findOneAndUpdate(
                { ticketId, status: 'closed', closeOutcome: 'success', archivedAt: null },
                { $set: { scheduledArchiveAt: retryAt }, $inc: { archiveAttempts: 1 } },
                { new: true }
            ).catch(updateError => {
                logger.error(`[Ticket Archive] Failed to schedule retry for ticket ${ticketId}:`, updateError);
                return null;
            });

            if (!updatedTicket) return;
            if (updatedTicket.archiveAttempts < 3) {
                scheduleTicketArchive(channel, guild, retryAt);
                return;
            }

            logger.error(`[Ticket Archive] Automatic retries exhausted for ticket ${ticketId}.`);
            await channel.send(
                '⚠️ Ticket belum berhasil masuk ke log arsip setelah beberapa percobaan. Staff perlu memeriksa konfigurasi dan izin channel log.'
            ).catch(sendError => {
                logger.error(`[Ticket Archive] Failed to post archive failure notice in ticket ${ticketId}:`, sendError);
            });
        }
    }, delay);
    ticketArchiveTimers.set(ticketId, timer);
}

async function recoverScheduledTicketArchives(client) {
    const scheduledTickets = await Ticket.find({
        status: 'closed',
        closeOutcome: 'success',
        archivedAt: null
    }).select('ticketId scheduledArchiveAt');

    for (const ticket of scheduledTickets) {
        const channel = await client.channels.fetch(ticket.ticketId).catch(error => {
            logger.error(`[Ticket Archive] Failed to fetch scheduled ticket ${ticket.ticketId}:`, error);
            return null;
        });
        if (!channel || !channel.guild) continue;

        const scheduledAt = ticket.scheduledArchiveAt || new Date();
        if (!ticket.scheduledArchiveAt) {
            await Ticket.updateOne(
                { ticketId: ticket.ticketId, status: 'closed', archivedAt: null },
                { $set: { scheduledArchiveAt: scheduledAt } }
            );
        }
        scheduleTicketArchive(channel, channel.guild, scheduledAt);
    }

    const potentiallyStuckTickets = await Ticket.find({
        status: 'open',
        closeOutcome: null,
        archivedAt: null,
        reopenedAt: null
    }).select('ticketId');

    for (const ticket of potentiallyStuckTickets) {
        const hasSuccessfulOrder = await Order.exists({ channelId: ticket.ticketId, status: 'success' });
        const hasActiveOrder = await Order.exists({
            channelId: ticket.ticketId,
            status: { $in: ['pending', 'paid'] }
        });
        if (!hasSuccessfulOrder || hasActiveOrder) continue;

        const channel = await client.channels.fetch(ticket.ticketId).catch(error => {
            logger.error(`[Ticket Archive] Failed to fetch possibly stuck ticket ${ticket.ticketId}:`, error);
            return null;
        });
        if (!channel?.messages) continue;

        const recentMessages = await channel.messages.fetch({ limit: 30 }).catch(error => {
            logger.error(`[Ticket Archive] Failed to inspect possibly stuck ticket ${ticket.ticketId}:`, error);
            return null;
        });
        const hasOrderAgainPanel = recentMessages?.some(message =>
            message.embeds.some(embed => embed.title === '🛍️ Mau Order Lagi?')
        );
        if (!hasOrderAgainPanel) continue;

        const scheduledAt = new Date();
        const updated = await Ticket.findOneAndUpdate(
            { ticketId: ticket.ticketId, status: 'open', reopenedAt: null, archivedAt: null },
            {
                $set: {
                    status: 'closed',
                    closeOutcome: 'success',
                    closedAt: scheduledAt,
                    scheduledArchiveAt: scheduledAt,
                    archiveAttempts: 0
                }
            },
            { new: true }
        );
        if (updated) scheduleTicketArchive(channel, channel.guild, scheduledAt);
    }
}

async function reopenTicketChannel(channel, guild) {
    const ticket = await Ticket.findOne({ ticketId: channel.id });
    if (!ticket) throw new Error('Ticket tidak ditemukan di database.');
    if (ticket.status !== 'closed') throw new Error('Ticket ini sedang terbuka.');

    const targetCategoryId = ticket.originalParentId
        || await settingsService.get('global_ticket_category_id');
    const targetCategory = targetCategoryId
        ? await guild.channels.fetch(targetCategoryId).catch(() => null)
        : null;
    if (targetCategory && targetCategory.type !== ChannelType.GuildCategory) {
        throw new Error(`Ticket parent ${targetCategoryId} bukan kategori Discord.`);
    }

    if (channel.name.endsWith(' (ARSIP)')) {
        await channel.setName(channel.name.slice(0, -' (ARSIP)'.length));
    }
    if (targetCategory) {
        await channel.setParent(targetCategory.id, { lockPermissions: false });
    }

    await channel.permissionOverwrites.set(await buildTicketPermissionOverwrites(ticket, guild, false));

    await Ticket.findOneAndUpdate(
        { ticketId: channel.id },
        {
            status: 'open',
            closeOutcome: null,
            reopenedAt: new Date(),
            closedAt: null,
            archivedAt: null,
            scheduledArchiveAt: null,
            archiveAttempts: 0
        }
    );

    await channel.send({
        embeds: [new EmbedBuilder()
            .setTitle('🔓 Ticket Dibuka Kembali')
            .setDescription('Ticket ini telah dibuka kembali oleh staf.')
            .setColor('#00ff00')],
        components: [new ActionRowBuilder().addComponents(
            new ButtonBuilder()
                .setCustomId('ticket_close')
                .setLabel('Close Ticket')
                .setStyle(ButtonStyle.Danger),
            new ButtonBuilder()
                .setCustomId('ticket_archive')
                .setLabel('Arsipkan Lagi')
                .setEmoji('📦')
                .setStyle(ButtonStyle.Secondary)
        )]
    });
    return channel;
}

async function reopenTicketFromLog(ticket, guild) {
    if (ticket.status !== 'closed') {
        throw new Error('Ticket ini sedang terbuka atau statusnya tidak valid.');
    }

    const parentId = ticket.originalParentId || await settingsService.get('global_ticket_category_id');
    const parent = parentId
        ? await guild.channels.fetch(parentId).catch(() => null)
        : null;
    if (parentId && (!parent || parent.type !== ChannelType.GuildCategory)) {
        throw new Error(`Kategori ticket asal ${parentId} tidak ditemukan atau bukan kategori.`);
    }

    const productSlug = (ticket.productName || 'ticket')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 20) || 'ticket';
    const channel = await guild.channels.create({
        name: `reopen-${productSlug}-${ticket.ownerId.slice(-6)}-${crypto.randomBytes(3).toString('hex')}`.slice(0, 100),
        type: ChannelType.GuildText,
        parent: parent?.id || null,
        permissionOverwrites: await buildTicketPermissionOverwrites(ticket, guild, false)
    });

    try {
        await Ticket.create({
            ticketId: channel.id,
            ownerId: ticket.ownerId,
            productId: ticket.productId || null,
            productName: ticket.productName,
            orderId: ticket.orderId,
            status: 'open',
            originalParentId: parent?.id || null,
            sourceTicketId: ticket.ticketId
        });
        await channel.send({
            embeds: [new EmbedBuilder()
                .setTitle('🔓 Ticket Dibuka Kembali')
                .setDescription('Ticket dibuka kembali sebagai channel baru. Riwayat percakapan sebelumnya tersimpan di arsip staff.')
                .addFields(
                    { name: 'Produk', value: ticket.productName || '-', inline: true },
                    { name: 'Order ID', value: ticket.orderId ? `\`${ticket.orderId}\`` : '-', inline: true }
                )
                .setColor('#00ff00')],
            components: [new ActionRowBuilder().addComponents(
                new ButtonBuilder()
                    .setCustomId('ticket_close')
                    .setLabel('Close Ticket')
                    .setStyle(ButtonStyle.Danger)
            )]
        });
        await Ticket.findOneAndUpdate(
            { ticketId: ticket.ticketId },
            { reopenedAt: new Date(), reopenedTicketId: channel.id }
        );
    } catch (error) {
        await Ticket.deleteOne({ ticketId: channel.id }).catch(cleanupError => {
            logger.error('[Ticket Reopen] Failed to remove partial reopened ticket record:', cleanupError);
        });
        await channel.delete('Failed to reopen archived ticket').catch(cleanupError => {
            logger.error('[Ticket Reopen] Failed to remove partial reopened channel:', cleanupError);
        });
        throw error;
    }

    return channel;
}

async function createTicketFromSession(interaction, session, client) {
    try {
        const orderId = `LB-${Date.now()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

        // Determine Category
        const categoryKey = session.type === 'gig' ? 'gig_category_id' : (session.type === 'visend' ? 'visend_category_id' : (session.type === 'copay' ? 'copay_category_id' : 'vilog_category_id'));
        const [configuredCategoryId, staffRoleId, adminRoleId, ownerRoleId] = await Promise.all([
            settingsService.get(categoryKey),
            settingsService.get('staff_role_id'),
            settingsService.get('admin_role_id'),
            settingsService.get('owner_role_id')
        ]);
        let categoryId = configuredCategoryId;
        if (!categoryId) {
            categoryId = await settingsService.get('global_ticket_category_id');
        }
        const categoryChannel = categoryId ? await interaction.guild.channels.fetch(categoryId).catch(() => null) : null;

        const permissions = [
            { id: interaction.guild.id, deny: ['ViewChannel'] },
            { id: interaction.user.id, allow: ['ViewChannel', 'SendMessages', 'ReadMessageHistory'] },
            { id: client.user.id, allow: ['ViewChannel', 'SendMessages', 'ReadMessageHistory', 'ManageChannels'] }
        ];

        if (staffRoleId) permissions.push({ id: staffRoleId, allow: ['ViewChannel', 'SendMessages', 'ReadMessageHistory'] });
        if (adminRoleId && adminRoleId !== staffRoleId) permissions.push({ id: adminRoleId, allow: ['ViewChannel', 'SendMessages', 'ReadMessageHistory'] });
        if (ownerRoleId && ownerRoleId !== staffRoleId && ownerRoleId !== adminRoleId) permissions.push({ id: ownerRoleId, allow: ['ViewChannel', 'SendMessages', 'ReadMessageHistory'] });

        const isGIG = session.type === 'gig';
        const isVisend = session.type === 'visend';
        
        const isCopay = session.type === 'copay';
        const isMM = session.type === 'mm_rekber';
        const isLimited = session.type === 'limited';
        const isBoost = session.type.startsWith('boost_');
        let robloxAvatarUrl = session.avatarUrl || null;
        if (!robloxAvatarUrl && session.robloxUsername && !isMM) {
            robloxAvatarUrl = await resolveRobloxAvatarUrl(session.robloxUsername, session.robloxId);
        }
        
        let productName = isGIG ? 'Gift In Game' : (isVisend ? 'Robux Via Send' : (isCopay ? 'Community Payout' : (isMM ? 'MM / Rekber' : (isLimited ? 'Limited Item' : 'Robux Via Login'))));
        if (isBoost) {
            productName = session.type === 'boost_fishit' ? 'Boost Fishit' : 'Boost Kalb';
        }
        const amountDisplay = session.amount;

        // Create Ticket Channel
        const channelPrefix = isBoost ? 'boost' : (isGIG ? 'gig' : (isVisend ? 'visend' : (isCopay ? 'copay' : (isMM ? 'mm' : (isLimited ? 'limited' : 'vilog')))));
        const channelName = (isMM || isLimited || isBoost) ? `${channelPrefix}-${interaction.user.username}` : `${channelPrefix}-${amountDisplay}r-${interaction.user.username}`;
        const channel = await interaction.guild.channels.create({
            name: channelName,
            type: 0, // GuildText
            parent: categoryChannel ? categoryChannel.id : null,
            permissionOverwrites: permissions
        });

        // Create DB Records
        try {
            await Order.create({
                orderId,
                userId: interaction.user.id,
                productName,
                price: session.price,
                subtotal: session.price,
                rounding: 0,
                status: 'pending',
                channelId: channel.id,
            details: isMM ? {
                buyer: session.buyer,
                seller: session.seller,
                item: session.item,
                notes: session.notes,
                selectedRange: session.selectedRange,
                fee: session.fee
            } : (isGIG ? {
                gameLink: session.gameLink,
                gamepassName: session.gamepassName,
                amount: session.amount,
                price: session.price,
                rate: session.rate,
                gigRegion: session.gigRegion,
                robloxUsername: session.robloxUsername
            } : (isCopay ? {
                username: session.robloxUsername,
                amount: session.amount,
                price: session.price
            } : (isLimited ? {
                username: session.robloxUsername,
                item: session.item,
                price: session.price,
                notes: session.notes
            } : (isBoost ? {
                username: session.robloxUsername,
                package: session.packageLabel,
                price: session.price
            } : {
                username: session.robloxUsername,
                password: session.robloxPassword,
                amount: session.amount,
                price: session.price,
                package: session.isCustom ? 'Custom' : undefined
            })))),
            snapshot: {
                productType: session.type,
                productName: productName,
                amount: session.amount || null,
                package: session.packageLabel || null,
                price: session.price,
                fee: session.fee || null,
                selectedRange: session.selectedRange || null,
                rate: session.rate || null,
                pricingType: session.isCustom ? 'custom' : 'normal',
                timestamp: Date.now()
            }
        });

        await Ticket.create({
            ticketId: channel.id,
            ownerId: interaction.user.id,
            productName,
            orderId,
            status: 'open'
        });
        } catch (e) {
            await channel.delete().catch(()=>{});
            throw e;
        }

        // Update Voice Status
        const voiceStatusService = require('../services/voiceStatusService');
        voiceStatusService.updateAllVoiceStatuses(interaction.client);
        const qrAttachment = await createQrAttachment();

        let ticketEmbed = new EmbedBuilder()
            .setTitle('🔍 Konfirmasi Pemesanan Robux')
            .setDescription(`Halo <@${interaction.user.id}>, silakan selesaikan pembayaran ke QRIS di bawah ini untuk melanjutkan pesanan Anda.\n\n━━━━━━━━━━━━━━━━━━\n\n👤 **Informasi Akun**\n• **Username:** \`${session.robloxUsername}\`\n• **Display Name:** \`${session.displayName}\`\n• **User ID:** \`${session.robloxId}\`\n\n📦 **Informasi Pesanan**\n• **Produk:** \`${isVisend ? 'Robux Via Send' : 'Robux Via Login'}\`\n• **Jumlah Robux:** \`${session.amount} Robux\`\n• **Total Harga:** \`Rp${session.price.toLocaleString('id-ID')}\`\n\n━━━━━━━━━━━━━━━━━━\n⚠️ *Harap pastikan semua data di atas sudah benar sebelum melakukan pembayaran.*`)
            .setColor('#2ecc71')

            .setFooter({ text: 'Sistem Tiket Otomatis' })
            .setTimestamp();
        
        if (isGIG) {
            ticketEmbed = new EmbedBuilder()
                .setTitle('🛒 Pesanan LyraBlox')
                .setDescription(
                    `Halo <@${interaction.user.id}>,\n\n` +
                    `Terima kasih telah menggunakan layanan Gift In Game LyraBlox.\n` +
                    `Pesanan Anda berhasil dibuat.\n\n━━━━━━━━━━━━━━━━━━━━━━\n\n` +
                    `📦 **Detail Pesanan**`
                )
                .setColor('#f43f5e')
                .addFields(
                    { name: '📦 Produk', value: 'Gift In Game', inline: true },
                    { name: '🌐 Region', value: session.gigRegion === 'indo' ? 'GIG Reg Indo' : 'GIG Reg Global', inline: true },
                    { name: '🎮 Game / Map', value: `\`\`\`text\n${session.gameLink || '-'}\n\`\`\``, inline: true },
                    { name: '🎁 Gamepass', value: `\`\`\`text\n${session.gamepassName || '-'}\n\`\`\``, inline: true },
                    { name: '💎 Harga Gamepass', value: `\`${session.amount.toLocaleString('id-ID')} Robux\``, inline: true },
                    { name: '💰 Total Pembayaran', value: `\`Rp ${session.price.toLocaleString('id-ID')}\``, inline: true },
                    { name: '👤 Username', value: `\`${session.robloxUsername}\``, inline: true },
                    { name: '📌 Status', value: '🟡 Pending', inline: true },
                    { name: '━━━━━━━━━━━━━━━━━━━━━━', value: '\u200b', inline: false },
                    { name: '💳 Pembayaran', value: `Silakan lakukan pembayaran sesuai dengan total yang tertera di atas.\n\n🟦 **GoPay**\n\`081393625527\`\n🏦 **BCA**\n\`4561218981\``, inline: false },
                    { name: '━━━━━━━━━━━━━━━━━━━━━━', value: '\u200b', inline: false },
                    { name: PAYMENT_NOTICE_TITLE, value: PAYMENT_NOTICE, inline: false }
                )
    
                .setTimestamp();
        } else if (isMM) {
            ticketEmbed = new EmbedBuilder()
                .setTitle('🛒 Pesanan LyraBlox')
                .setDescription(
                    `Halo <@${interaction.user.id}>,\n\n` +
                    `Terima kasih telah menggunakan layanan MM / Rekber LyraBlox.\n` +
                    `Pesanan Anda berhasil dibuat.\n\n━━━━━━━━━━━━━━━━━━━━━━\n\n` +
                    `📦 **Detail Transaksi**`
                )
                .setColor('#f59e0b')
                .addFields(
                    { name: 'Kategori', value: 'MM / Rekber', inline: true },
                    { name: 'Buyer', value: `\`${session.buyer}\``, inline: true },
                    { name: 'Seller', value: `\`${session.seller}\``, inline: true },
                    { name: 'Barang / Item', value: `\`${session.item}\``, inline: false },
                    { name: 'Catatan', value: `\`${session.notes || '-'}\``, inline: false },
                    { name: 'Rentang Nominal', value: `\`${session.selectedRange}\``, inline: true },
                    { name: 'Fee', value: `\`Rp${session.fee.toLocaleString('id-ID')}\``, inline: true },
                    { name: 'Total Pembayaran', value: `\`Rp${session.price.toLocaleString('id-ID')}\``, inline: true },
                    { name: '📌 Status', value: '🟡 Waiting Payment', inline: true },
                    { name: '━━━━━━━━━━━━━━━━━━━━━━', value: '\u200b', inline: false },
                    { name: '💳 Pembayaran', value: `Silakan lakukan pembayaran fee sesuai dengan total yang tertera di atas.\n\n🟦 **GoPay**\n\`081393625527\`\n🏦 **BCA**\n\`4561218981\``, inline: false },
                    { name: '━━━━━━━━━━━━━━━━━━━━━━', value: '\u200b', inline: false },
                    { 
                        name: '📝 Catatan Pembayaran', 
                        value: 
                            '• Setelah pembayaran fee selesai, kirim bukti transfer langsung pada Ticket ini.\n' +
                            '• Mohon tunggu hingga Staff memverifikasi pembayaran Anda secara manual.\n' +
                            '• Setelah fee terkonfirmasi, grup MM akan dibuat atau dilanjutkan.',
                        inline: false 
                    }
                )
    
                .setTimestamp();
        } else if (isLimited) {
            ticketEmbed = new EmbedBuilder()
                .setTitle('📦 Pesanan LyraBlox')
                .setDescription(
                    `Halo <@${interaction.user.id}>,\n\n` +
                    `Terima kasih telah mempercayai LyraBlox.\n` +
                    `Pesanan berhasil dibuat.\n\n━━━━━━━━━━━━━━━━━━\n\n`
                )
                .setColor('#a855f7')
                .addFields(
                    { name: '📦 Produk', value: 'Limited Item', inline: true },
                    { name: '👤 Username Roblox', value: `\`${session.robloxUsername}\``, inline: true },
                    { name: '💎 Nama Item', value: `\`${session.item}\``, inline: true },
                    { name: '💰 Harga', value: `\`Rp ${session.price.toLocaleString('id-ID')}\``, inline: true },
                    { name: '📌 Status', value: '🟡 Pending Payment', inline: true },
                    { name: '📝 Catatan', value: `\`${session.notes || '-'}\``, inline: false },
                    { name: '━━━━━━━━━━━━━━━━━━', value: '\u200b', inline: false },
                    { name: '💳 Pembayaran', value: `Silakan lakukan pembayaran sesuai dengan total yang tertera di atas.\n\n🟦 **GoPay**\n\`081393625527\`\n🏦 **BCA**\n\`4561218981\``, inline: false },
                    { name: '━━━━━━━━━━━━━━━━━━', value: '\u200b', inline: false },
                    { name: PAYMENT_NOTICE_TITLE, value: PAYMENT_NOTICE, inline: false }
                )
    
                .setTimestamp();
        } else if (isBoost) {
            ticketEmbed = new EmbedBuilder()
                .setTitle('🛒 Pesanan LyraBlox - Boost')
                .setDescription(
                    `Halo <@${interaction.user.id}>,\n\n` +
                    `Terima kasih telah memesan layanan Boost di LyraBlox.\n` +
                    `Pesanan berhasil dibuat.\n\n━━━━━━━━━━━━━━━━━━\n\n`
                )
                .setColor('#ff9900')
                .addFields(
                    { name: '📦 Produk', value: productName, inline: true },
                    { name: '🎁 Paket', value: `\`${session.packageLabel}\``, inline: true },
                    { name: '💰 Harga', value: `\`Rp ${session.price.toLocaleString('id-ID')}\``, inline: true },
                    { name: '👤 Username Roblox', value: `\`${session.robloxUsername}\``, inline: true },
                    { name: '📌 Status', value: '🟡 Pending Payment', inline: true },
                    { name: '━━━━━━━━━━━━━━━━━━', value: '\u200b', inline: false },
                    { name: '💳 Pembayaran', value: `Silakan lakukan pembayaran sesuai nominal di atas.\n\n🟦 **GoPay**\n\`081393625527\`\n🏦 **BCA**\n\`4561218981\``, inline: false },
                    { name: '━━━━━━━━━━━━━━━━━━', value: '\u200b', inline: false },
                    { 
                        name: '📝 Catatan Pembayaran', 
                        value: 
                            '• Setelah pembayaran selesai, kirim bukti transfer langsung pada Ticket ini.\n' +
                            '• Mohon tunggu hingga Staff memverifikasi pembayaran Anda secara manual.',
                        inline: false 
                    }
                )
    
                .setTimestamp();
        } else {
            ticketEmbed = new EmbedBuilder()
                .setTitle('🛒 Pesanan LyraBlox')
                .setDescription(`Halo <@${interaction.user.id}>, pesananmu sudah masuk. Silakan lanjutkan pembayaran sesuai instruksi di bawah.`)
                .addFields(
                    { name: '📦 Produk', value: productName, inline: true },
                    { name: '🎁 Paket', value: session.isCustom ? 'Custom' : (session.packageLabel || `${session.amount.toLocaleString('id-ID')} Robux`), inline: true },
                    { name: '💎 Jumlah Robux', value: `${session.amount.toLocaleString('id-ID')} Robux`, inline: true },
                    { name: '💰 Total', value: `Rp ${session.price.toLocaleString('id-ID')}`, inline: true },
                    { name: '👤 Username', value: `\`${session.robloxUsername}\``, inline: true },
                    { name: '📌 Status', value: '🟡 Pending', inline: true },
                    ...(isVisend ? [] : [{ name: '🔑 Password', value: `||${session.robloxPassword}||`, inline: true }]),
                    { name: '━━━━━━━━━━━━━━━━━━━━━━', value: '\u200b', inline: false },
                    { name: '💳 Pembayaran', value: `Silakan lakukan pembayaran sesuai dengan total yang tertera di atas.\n\n🟦 **GoPay**\n\`081393625527\`\n🏦 **BCA**\n\`4561218981\``, inline: false },
                    { name: '━━━━━━━━━━━━━━━━━━━━━━', value: '\u200b', inline: false },
                    { name: PAYMENT_NOTICE_TITLE, value: PAYMENT_NOTICE, inline: false }
                )
                .setColor('#ffaa00')
    
                .setTimestamp();
        }

        if (session.robloxUsername && !isMM) {
            ticketEmbed.setThumbnail(robloxAvatarUrl || 'https://tr.rbxcdn.com/default-headshot');
        }

        const row = new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(`robux_deliver_${orderId}`).setLabel('Mark Delivered').setStyle(ButtonStyle.Success),
            new ButtonBuilder().setCustomId(`copy_user_${orderId}`).setLabel('📋 Copy Username').setStyle(ButtonStyle.Secondary),
            new ButtonBuilder().setCustomId('ticket_close').setLabel('Close Ticket').setStyle(ButtonStyle.Danger)
        );
        
        const row2 = new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId('ticket_delete_order').setLabel('🗑️ Hapus Pesanan').setStyle(ButtonStyle.Secondary)
        );

        if (isGIG) {
            row2.addComponents(
                new ButtonBuilder().setCustomId('gig_region_change').setLabel('🔄 Ajukan Ganti Region').setStyle(ButtonStyle.Secondary)
            );
        }

        if (isVisend) {
            row2.addComponents(
                new ButtonBuilder().setCustomId('tutorial_v2l').setLabel('🔐 Tutorial V2L').setStyle(ButtonStyle.Secondary),
                new ButtonBuilder().setCustomId('tutorial_cek_limit').setLabel('📊 Cek Limit Robux').setStyle(ButtonStyle.Secondary)
            );
        }

        const staffMention = staffRoleId ? `<@&${staffRoleId}>` : '';
        const adminMention = adminRoleId ? `<@&${adminRoleId}>` : '';
        await channel.send(`${interaction.user} | ${staffMention} ${adminMention}`);
        await channel.send({ 
            embeds: [ticketEmbed], 
            components: [row, row2]
        });
        await channel.send({
            content: '📷 **QR Code Pembayaran:**',
            files: [qrAttachment]
        });

        await interaction.editReply({ content: `✅ Pesanan dikonfirmasi! Silakan lanjutkan pembayaran di tiket: ${channel}`, embeds: [], components: [] });
    } catch (err) {
        logger.error('[InteractionCreate] Error confirming order:', err);
        return interaction.editReply({ content: '❌ Terjadi kesalahan saat memproses pesanan.', embeds: [], components: [] });
    }
}
module.exports = {
    name: Events.InteractionCreate,
    async execute(interaction, client) {
        try {
        // Handle Slash Commands
        if (interaction.isChatInputCommand()) {
            const command = client.commands.get(interaction.commandName);
            if (!command) {
                console.error(`No command matching ${interaction.commandName} was found.`);
                return;
            }

            const startTime = Date.now();
            try {
                await command.execute(interaction);
                const latency = Date.now() - startTime;
                const metricsService = require('../services/metricsService');
                metricsService.recordCommand(interaction.commandName, latency);
            } catch (error) {
                console.error('Command Execution Error:', error);
                const replyOpts = { content: 'Terdapat kesalahan saat mengeksekusi command ini!', ephemeral: true };
                if (interaction.replied || interaction.deferred) {
                    await interaction.followUp(replyOpts).catch(() => {});
                } else {
                    await interaction.reply(replyOpts).catch(() => {});
                }
            }
            return;
        }

            // Centralized Order Handler Logic
            // deferred = true means interaction.deferReply() was already called, use editReply
            const handleOrderClick = async (type, deferred = false) => {
                const setting = await getStoreSetting();
                
                // Product-specific status check
                if (setting.products) {
                    let productEnabled = true;
                    
                    if (type === 'vilog') {
                        productEnabled = setting.products.robux_login.enabled;
                    } else if (type === 'visend') {
                        productEnabled = setting.products.robux_send.enabled;
                    } else if (type === 'gig' || type === 'boost') { // boost is tied to gig status
                        productEnabled = setting.products.gift_in_game.enabled;
                    }
                    
                    if (!productEnabled) {
                        const closedEmbed = new EmbedBuilder()
                            .setTitle('🔴 Layanan Sedang Ditutup')
                            .setDescription('Mohon maaf.\nLayanan ini sedang tidak menerima pesanan.\nSilakan coba kembali nanti.')
                            .setColor('#ff0000');
                        
                        if (deferred) {
                            await interaction.editReply({ embeds: [closedEmbed] });
                        } else {
                            await interaction.reply({ embeds: [closedEmbed], ephemeral: true });
                        }
                        return 'closed';
                    }
                }
                
                return 'proceed'; // Let the code proceed
            };

        // Handle String Select Menus
        if (interaction.isStringSelectMenu()) {
            if (interaction.replied || interaction.deferred) return;
            const { customId } = interaction;

            if (customId.startsWith('gig_region_select:')) {
                await interaction.deferUpdate();

                const orderId = customId.split(':')[1];
                const region = interaction.values[0];
                const ticket = await Ticket.findOne({
                    ticketId: interaction.channel.id,
                    status: 'open',
                    productName: 'Gift In Game'
                });
                if (!ticket || ticket.ownerId !== interaction.user.id) {
                    return interaction.editReply({ content: '❌ Hanya pemilik ticket GIG yang dapat mengajukan perubahan region.', components: [] });
                }
                if (ticket.orderId !== orderId) {
                    return interaction.editReply({ content: '❌ Hanya region pesanan GIG utama yang dapat diubah dari tombol ini.', components: [] });
                }

                const order = await Order.findOne({
                    orderId,
                    channelId: interaction.channel.id,
                    productName: 'Gift In Game'
                });
                if (!order || order.status !== 'pending') {
                    return interaction.editReply({ content: '❌ Region hanya dapat diubah pada pesanan GIG yang masih menunggu pembayaran.', components: [] });
                }

                if (!['indo', 'global'].includes(region)) {
                    return interaction.editReply({ content: '❌ Region tidak valid.', components: [] });
                }

                const currentRegion = order.details?.gigRegion || 'global';
                if (region === currentRegion) {
                    return interaction.editReply({ content: 'ℹ️ Pesanan ini sudah menggunakan region tersebut.', components: [] });
                }
                if (order.details?.regionChangeRequest?.status === 'pending') {
                    return interaction.editReply({ content: '⏳ Permintaan perubahan region sebelumnya masih menunggu persetujuan staff.', components: [] });
                }

                const amount = Number(order.details?.amount);
                if (!Number.isFinite(amount) || amount <= 0) {
                    return interaction.editReply({ content: '❌ Jumlah Robux pada pesanan tidak valid. Hubungi staff.', components: [] });
                }

                const configService = require('../services/configService');
                const config = await configService.getGlobalConfig();
                const rate = region === 'indo'
                    ? (config.gigRateIndo || config.gigRate || 95)
                    : (config.gigRateGlobal || config.gigRate || 90);
                const newPrice = Math.ceil(amount * rate / 500) * 500;
                const requestId = crypto.randomBytes(4).toString('hex');
                const request = {
                    requestId,
                    status: 'pending',
                    region,
                    rate,
                    price: newPrice,
                    requestedBy: interaction.user.id,
                    requestedAt: new Date()
                };
                const updatedOrder = await Order.findOneAndUpdate(
                    {
                        orderId,
                        channelId: interaction.channel.id,
                        productName: 'Gift In Game',
                        status: 'pending',
                        'details.gigRegion': currentRegion,
                        'details.regionChangeRequest.status': { $ne: 'pending' }
                    },
                    { $set: { 'details.regionChangeRequest': request } },
                    { new: true }
                );
                if (!updatedOrder) {
                    return interaction.editReply({ content: '⏳ Pesanan berubah atau sudah memiliki permintaan yang menunggu staff.', components: [] });
                }

                const regionName = region === 'indo' ? 'GIG Reg Indo' : 'GIG Reg Global';
                const currentRegionName = currentRegion === 'indo' ? 'GIG Reg Indo' : 'GIG Reg Global';
                const requestEmbed = new EmbedBuilder()
                    .setTitle('🔄 Permintaan Ganti Region GIG')
                    .setDescription(`Pembeli <@${interaction.user.id}> meminta perubahan region. Staff harus menyetujui sebelum harga/order diperbarui.`)
                    .addFields(
                        { name: 'Order ID', value: `\`${order.orderId}\``, inline: true },
                        { name: 'Jumlah Robux', value: `\`${amount.toLocaleString('id-ID')} Robux\``, inline: true },
                        { name: 'Region Saat Ini', value: currentRegionName, inline: true },
                        { name: 'Region Diminta', value: regionName, inline: true },
                        { name: 'Harga Saat Ini', value: `Rp ${order.price.toLocaleString('id-ID')}`, inline: true },
                        { name: 'Harga Jika Disetujui', value: `Rp ${newPrice.toLocaleString('id-ID')}`, inline: true }
                    )
                    .setColor('#f59e0b')
                    .setTimestamp();
                const requestRow = new ActionRowBuilder().addComponents(
                    new ButtonBuilder()
                        .setCustomId(`gig_region_approve:${order.orderId}:${requestId}`)
                        .setLabel('Setujui & Ubah Harga')
                        .setStyle(ButtonStyle.Success),
                    new ButtonBuilder()
                        .setCustomId(`gig_region_reject:${order.orderId}:${requestId}`)
                        .setLabel('Tolak')
                        .setStyle(ButtonStyle.Danger)
                );

                try {
                    const staffRoleId = await settingsService.get('staff_role_id');
                    await interaction.channel.send({
                        content: staffRoleId ? `<@&${staffRoleId}>` : 'Staff, mohon tinjau permintaan ini.',
                        embeds: [requestEmbed],
                        components: [requestRow]
                    });
                } catch (error) {
                    await Order.updateOne(
                        { orderId, channelId: interaction.channel.id, 'details.regionChangeRequest.requestId': requestId },
                        { $unset: { 'details.regionChangeRequest': '' } }
                    );
                    logger.error('[GIG Region] Failed to send staff approval request:', error);
                    return interaction.editReply({ content: '❌ Gagal mengirim permintaan ke staff. Silakan coba lagi.', components: [] });
                }

                return interaction.editReply({ content: '✅ Permintaan perubahan region sudah dikirim ke staff. Harga belum berubah sampai staff menyetujui.', components: [] });
            }

            if (customId === 'ticket_select_delete_order') {
                const ticketOrderService = require('../services/ticketOrderService');
                const isStaff = await ticketOrderService.isStaff(interaction);
                if (!isStaff) {
                    return interaction.reply({ content: '❌ Hanya staf yang dapat menghapus pesanan.', ephemeral: true });
                }

                const selectedOrderId = interaction.values[0];
                const orderToCancel = await Order.findOne({ orderId: selectedOrderId, channelId: interaction.channel.id });

                if (!orderToCancel || orderToCancel.status === 'cancelled' || orderToCancel.status === 'success') {
                    return interaction.update({ content: '❌ Pesanan tidak ditemukan atau sudah tidak aktif.', embeds: [], components: [] });
                }

                let detailText = `• **Order ID:** \`${orderToCancel.orderId}\`\n• **Produk:** \`${orderToCancel.productName}\`\n• **Harga:** \`Rp ${(orderToCancel.price || 0).toLocaleString('id-ID')}\``;
                if (orderToCancel.details && orderToCancel.details.amount) {
                    detailText += `\n• **Jumlah Robux:** \`${orderToCancel.details.amount} Robux\``;
                }
                if (orderToCancel.details && (orderToCancel.details.username || orderToCancel.details.robloxUsername)) {
                    detailText += `\n• **Username Roblox:** \`${orderToCancel.details.username || orderToCancel.details.robloxUsername}\``;
                }

                const confirmEmbed = new EmbedBuilder()
                    .setTitle('⚠️ Konfirmasi Hapus Pesanan')
                    .setDescription(`Apakah Anda yakin ingin membatalkan pesanan berikut dari tiket ini?\n\n${detailText}\n\n*Tiket akan tetap terbuka dan total tagihan tiket akan otomatis disesuaikan.*`)
                    .setColor('#f59e0b');

                const confirmRow = new ActionRowBuilder().addComponents(
                    new ButtonBuilder()
                        .setCustomId(`ticket_confirm_delete_${selectedOrderId}`)
                        .setLabel('Ya, Hapus Pesanan')
                        .setEmoji('🗑️')
                        .setStyle(ButtonStyle.Danger),
                    new ButtonBuilder()
                        .setCustomId('ticket_cancel_delete_order')
                        .setLabel('Batal')
                        .setEmoji('❌')
                        .setStyle(ButtonStyle.Secondary)
                );

                return await interaction.update({ embeds: [confirmEmbed], components: [confirmRow] });
            }

            if (customId.startsWith('select_pricelist_')) {
                const pricelistHandler = require('./pricelistInteractionHandler');
                return await pricelistHandler.handleSelectMenu(interaction);
            }

            if (customId === 'select_mm_fee') {
                const mmRekberService = require('../services/mmRekberService');
                return await mmRekberService.handleFeeSelection(interaction);
            }

            if (customId === 'mm_fee_select_action') {
                const action = interaction.values[0];
                let fee = null;

                if (action !== 'create_new') {
                    const configService = require('../services/configService');
                    const fees = await configService.getMMFees();
                    fee = fees.find(f => f._id.toString() === action);
                }

                const modal = new ModalBuilder()
                    .setCustomId(action === 'create_new' ? 'modal_mm_fee_create' : `modal_mm_fee_edit_${action}`)
                    .setTitle(action === 'create_new' ? 'Tambah Fee MM' : 'Edit Fee MM');

                const minInput = new TextInputBuilder()
                    .setCustomId('minAmount')
                    .setLabel('Minimal Transaksi (Rp)')
                    .setStyle(TextInputStyle.Short)
                    .setValue(fee ? fee.minAmount.toString() : '0')
                    .setRequired(true);

                const maxInput = new TextInputBuilder()
                    .setCustomId('maxAmount')
                    .setLabel('Maksimal Transaksi (Rp)')
                    .setStyle(TextInputStyle.Short)
                    .setValue(fee ? fee.maxAmount.toString() : '999999999')
                    .setRequired(true);

                const feeInput = new TextInputBuilder()
                    .setCustomId('feeAmount')
                    .setLabel('Biaya Fee (Rp)')
                    .setStyle(TextInputStyle.Short)
                    .setValue(fee ? fee.fee.toString() : '5000')
                    .setRequired(true);
                
                const displayOrderInput = new TextInputBuilder()
                    .setCustomId('displayOrder')
                    .setLabel('Urutan Display')
                    .setStyle(TextInputStyle.Short)
                    .setValue(fee ? (fee.displayOrder || 0).toString() : '0')
                    .setRequired(true);

                modal.addComponents(
                    new ActionRowBuilder().addComponents(minInput),
                    new ActionRowBuilder().addComponents(maxInput),
                    new ActionRowBuilder().addComponents(feeInput),
                    new ActionRowBuilder().addComponents(displayOrderInput)
                );

                return await interaction.showModal(modal);
            }

            if (customId.startsWith('verify_answer_')) {
                const questionIndex = parseInt(customId.split('_')[2]);
                const selectedAnswer = interaction.values[0];

                const Verification = require('../models/Verification');
                const doc = await Verification.findOne({ discordId: interaction.user.id });

                if (!doc || doc.status !== 'active' || !doc.activeSession) {
                    return interaction.reply({ content: '❌ Sesi verifikasi tidak ditemukan atau sudah kedaluwarsa. Silakan mulai ulang.', ephemeral: true });
                }

                if (doc.activeSession.questions[questionIndex]) {
                    doc.activeSession.questions[questionIndex].selectedAnswer = selectedAnswer;
                    doc.activeSession.currentIndex += 1;
                    doc.markModified('activeSession');
                    await doc.save();
                }

                const verificationService = require('../services/verificationService');
                return verificationService.renderWizardStep(interaction, doc, false);
            }


            if (customId === 'vilog_select_package') {
                const selectedValue = interaction.values[0];
                const [amount, price] = selectedValue.split(':');
                const isRobloxPlus = amount === 'plus';

                const modal = new ModalBuilder()
                    .setCustomId(`vilog_modal_order:${amount}:${price}`)
                    .setTitle(isRobloxPlus ? 'Order ROBLOX PLUS' : `Order ${amount} Robux Vilog`);

                const usernameInput = new TextInputBuilder()
                    .setCustomId('roblox_username')
                    .setLabel('Username Roblox')
                    .setPlaceholder('Masukkan username Roblox Anda')
                    .setStyle(TextInputStyle.Short)
                    .setRequired(true);

                const passwordInput = new TextInputBuilder()
                    .setCustomId('roblox_password')
                    .setLabel('Password Roblox')
                    .setPlaceholder('Masukkan password Roblox Anda')
                    .setStyle(TextInputStyle.Short)
                    .setRequired(true);

                modal.addComponents(
                    new ActionRowBuilder().addComponents(usernameInput),
                    new ActionRowBuilder().addComponents(passwordInput)
                );

                return await interaction.showModal(modal);
            }

            if (customId === 'boost_fishit_select_package' || customId === 'boost_kalb_select_package') {
                const check = await handleOrderClick('boost');
                if (check !== 'proceed') return;
                
                const selectedValue = interaction.values[0];
                const [packageLabel, price] = selectedValue.split(':');
                const isFishit = customId === 'boost_fishit_select_package';

                const modal = new ModalBuilder()
                    .setCustomId(`boost_modal_order:${isFishit ? 'fishit' : 'kalb'}:${packageLabel}:${price}`)
                    .setTitle(`Order Boost ${isFishit ? 'Fishit' : 'Kalb'}`);

                const usernameInput = new TextInputBuilder()
                    .setCustomId('roblox_username')
                    .setLabel('Username Roblox')
                    .setPlaceholder('Masukkan username Roblox Anda')
                    .setStyle(TextInputStyle.Short)
                    .setRequired(true);

                modal.addComponents(
                    new ActionRowBuilder().addComponents(usernameInput)
                );

                try {
                    return await interaction.showModal(modal);
                } catch(e) {
                    return; // Ignore race condition / already acknowledged
                }
            }

            if (customId === 'visend_select_package') {
                const selectedValue = interaction.values[0];

                if (selectedValue === 'divider:0' || selectedValue === 'custom:0') {
                    return interaction.reply({ content: '❌ Pilihan tidak valid.', ephemeral: true });
                }

                const [amount, price] = selectedValue.split(':');

                const modal = new ModalBuilder()
                    .setCustomId(`visend_modal_order:${amount}:${price}`)
                    .setTitle(`Order ${amount} Robux Visend`);

                const usernameInput = new TextInputBuilder()
                    .setCustomId('roblox_username')
                    .setLabel('Username Roblox (Tujuan)')
                    .setPlaceholder('Masukkan username Roblox tujuan Gift')
                    .setStyle(TextInputStyle.Short)
                    .setRequired(true);

                modal.addComponents(
                    new ActionRowBuilder().addComponents(usernameInput)
                );

                return await interaction.showModal(modal);
            }

            if (customId === 'copay_select_package') {
                const [packageId, amount, price] = interaction.values[0].split(':');

                const modal = new ModalBuilder()
                    .setCustomId(`copay_modal_order:${packageId}:${amount}:${price}`)
                    .setTitle('Konfirmasi Pesanan Community Payout');

                const robloxUsernameInput = new TextInputBuilder()
                    .setCustomId('roblox_username')
                    .setLabel('Username Roblox Tujuan')
                    .setPlaceholder('Masukkan Username Roblox...')
                    .setStyle(TextInputStyle.Short)
                    .setRequired(true);

                modal.addComponents(new ActionRowBuilder().addComponents(robloxUsernameInput));
                return await interaction.showModal(modal);
            }
        }

        if (interaction.isButton()) {
            const { customId } = interaction;

            if (customId === 'order_again_dismiss') {
                const ticket = await Ticket.findOne({ ticketId: interaction.channel.id });
                if (!ticket || ticket.ownerId !== interaction.user.id) {
                    return interaction.reply({ content: '❌ Hanya pemilik ticket yang dapat menutup penawaran ini.', ephemeral: true });
                }
                return interaction.update({
                    content: '✅ Baik, terima kasih sudah berbelanja di LyraBlox.',
                    embeds: [],
                    components: []
                });
            }

            if (customId === 'gig_region_change') {
                await interaction.deferReply({ ephemeral: true });

                const ticket = await Ticket.findOne({
                    ticketId: interaction.channel.id,
                    status: 'open',
                    productName: 'Gift In Game'
                });
                if (!ticket || ticket.ownerId !== interaction.user.id) {
                    return interaction.editReply('❌ Hanya pemilik ticket GIG yang dapat mengajukan perubahan region.');
                }

                const order = await Order.findOne({
                    orderId: ticket.orderId,
                    channelId: interaction.channel.id,
                    productName: 'Gift In Game'
                });
                if (!order) {
                    return interaction.editReply('❌ Pesanan GIG utama tidak ditemukan di ticket ini.');
                }
                if (order.status !== 'pending') {
                    return interaction.editReply('❌ Region hanya dapat diubah sebelum pembayaran dikonfirmasi.');
                }
                if (order.details?.regionChangeRequest?.status === 'pending') {
                    return interaction.editReply('⏳ Permintaan perubahan region sebelumnya masih menunggu persetujuan staff.');
                }

                const regionSelect = new StringSelectMenuBuilder()
                    .setCustomId(`gig_region_select:${order.orderId}`)
                    .setPlaceholder('Pilih region yang benar')
                    .addOptions(
                        { label: 'GIG Reg Global', value: 'global', description: 'Region Global' },
                        { label: 'GIG Reg Indo', value: 'indo', description: 'Region Indonesia' }
                    );
                return interaction.editReply({
                    content: 'Pilih region tujuan. Harga baru hanya diterapkan setelah disetujui staff.',
                    components: [new ActionRowBuilder().addComponents(regionSelect)]
                });
            }

            if (customId.startsWith('gig_region_approve:') || customId.startsWith('gig_region_reject:')) {
                await interaction.deferReply({ ephemeral: true });

                const ticketOrderService = require('../services/ticketOrderService');
                if (!(await ticketOrderService.isStaff(interaction))) {
                    return interaction.editReply('❌ Hanya staff yang dapat menyetujui atau menolak perubahan region.');
                }

                const [action, orderId, requestId] = customId.split(':');
                const order = await Order.findOne({
                    orderId,
                    channelId: interaction.channel.id,
                    productName: 'Gift In Game',
                    status: 'pending',
                    'details.regionChangeRequest.status': 'pending',
                    'details.regionChangeRequest.requestId': requestId
                });
                if (!order) {
                    return interaction.editReply('❌ Permintaan sudah diproses, kedaluwarsa, atau pesanan tidak lagi menunggu pembayaran.');
                }

                const ticket = await Ticket.findOne({ ticketId: interaction.channel.id, status: 'open' });
                if (!ticket) {
                    return interaction.editReply('❌ Ticket sudah ditutup; perubahan region tidak dapat diproses.');
                }

                const request = order.details.regionChangeRequest;
                if (action === 'gig_region_reject') {
                    const rejectedOrder = await Order.findOneAndUpdate(
                        {
                            orderId,
                            channelId: interaction.channel.id,
                            status: 'pending',
                            'details.regionChangeRequest.status': 'pending',
                            'details.regionChangeRequest.requestId': requestId
                        },
                        {
                            $set: {
                                'details.regionChangeRequest.status': 'rejected',
                                'details.regionChangeRequest.rejectedBy': interaction.user.id,
                                'details.regionChangeRequest.rejectedAt': new Date()
                            }
                        },
                        { new: true }
                    );
                    if (!rejectedOrder) {
                        return interaction.editReply('❌ Permintaan sudah diproses oleh staff lain.');
                    }

                    await interaction.message.edit({
                        content: `❌ Staff <@${interaction.user.id}> menolak permintaan perubahan region untuk order \`${orderId}\`.`,
                        components: []
                    });
                    return interaction.editReply('✅ Permintaan perubahan region ditolak. Harga order tidak berubah.');
                }

                if (!['indo', 'global'].includes(request.region)) {
                    return interaction.editReply('❌ Region pada permintaan tidak valid.');
                }
                const amount = Number(order.details?.amount);
                const rate = Number(request.rate);
                if (!Number.isFinite(amount) || amount <= 0 || !Number.isFinite(rate) || rate <= 0) {
                    return interaction.editReply('❌ Data jumlah Robux atau rate tidak valid. Hubungi admin.');
                }

                const subtotal = amount * rate;
                const newPrice = Math.ceil(subtotal / 500) * 500;
                const previousPrice = order.price;
                const updatedOrder = await Order.findOneAndUpdate(
                    {
                        orderId,
                        channelId: interaction.channel.id,
                        productName: 'Gift In Game',
                        status: 'pending',
                        'details.regionChangeRequest.status': 'pending',
                        'details.regionChangeRequest.requestId': requestId
                    },
                    {
                        $set: {
                            price: newPrice,
                            subtotal,
                            rounding: newPrice - subtotal,
                            'details.gigRegion': request.region,
                            'details.rate': rate,
                            'details.price': newPrice,
                            'details.regionChangeRequest.status': 'approved',
                            'details.regionChangeRequest.approvedBy': interaction.user.id,
                            'details.regionChangeRequest.approvedAt': new Date(),
                            'snapshot.rate': rate,
                            'snapshot.price': newPrice,
                            'snapshot.timestamp': Date.now()
                        }
                    },
                    { new: true }
                );
                if (!updatedOrder) {
                    return interaction.editReply('❌ Permintaan sudah diproses oleh staff lain.');
                }

                const refreshResult = await ticketOrderService.updateTicketEmbedAndComponents(interaction.channel, client);
                if (!refreshResult.botMsg) {
                    logger.error(`[GIG Region] Could not locate the main ticket embed for order ${orderId}.`);
                }
                const regionName = request.region === 'indo' ? 'GIG Reg Indo' : 'GIG Reg Global';
                await interaction.message.edit({
                    content: `✅ Staff <@${interaction.user.id}> menyetujui perubahan region order \`${orderId}\` menjadi **${regionName}**. Harga order diperbarui dari **Rp ${previousPrice.toLocaleString('id-ID')}** menjadi **Rp ${newPrice.toLocaleString('id-ID')}**.`,
                    components: []
                });
                return interaction.editReply(`✅ Region dan harga order \`${orderId}\` berhasil diperbarui. Tidak ada order atau tagihan baru yang dibuat.`);
            }

            if (customId === 'verify') {
                const verificationService = require('../services/verificationService');
                return await verificationService.handleVerifyButton(interaction);
            }

            if (customId.startsWith('leaderboard_')) {
                if (interaction.replied || interaction.deferred) return;
                try {
                    await interaction.deferUpdate();
                } catch (e) {
                    if (e.code === 40060) return; // Ignore already acknowledged
                    console.error(e);
                }
                const timeframe = customId.replace('leaderboard_', '');
                try {
                    const { generateLeaderboardEmbed } = require('../services/leaderboardHelper');
                    const result = await generateLeaderboardEmbed(interaction.user, timeframe);
                    await interaction.editReply({ embeds: [result.embed], components: [result.row] });
                } catch (error) {
                    console.error('Error generating leaderboard from button:', error);
                    await interaction.followUp({ content: '❌ Terjadi kesalahan saat memuat leaderboard.', ephemeral: true });
                }
                return;
            }



            // Pricelist User & Admin Actions
            if (customId.startsWith('pricelist_') || customId === 'dashboard_menu_pricelist') {
                const pricelistHandler = require('./pricelistInteractionHandler');
                return await pricelistHandler.handleButton(interaction);
            }

            // Dashboard Management Menus
            if (customId === 'dashboard_menu_inventory') {
                const member = interaction.member || await interaction.guild.members.fetch(interaction.user.id);
                if (interaction.guild.ownerId !== interaction.user.id && !member.permissions.has('Administrator')) {
                    return interaction.reply({ content: '❌ Anda tidak memiliki izin.', ephemeral: true });
                }

                const configService = require('../services/configService');
                const config = await configService.getGlobalConfig();

                const modal = new ModalBuilder()
                    .setCustomId('modal_inventory_management')
                    .setTitle('Inventory Management');

                const gigInput = new TextInputBuilder()
                    .setCustomId('input_gig_stock')
                    .setLabel('Stock Gift In Game (GIG)')
                    .setStyle(TextInputStyle.Short)
                    .setValue(config.gigStock ? config.gigStock.toString() : '0')
                    .setRequired(true);

                const sendInput = new TextInputBuilder()
                    .setCustomId('input_send_stock')
                    .setLabel('Stock Robux Via Send')
                    .setStyle(TextInputStyle.Short)
                    .setValue(config.sendStock ? config.sendStock.toString() : '0')
                    .setRequired(true);

                modal.addComponents(
                    new ActionRowBuilder().addComponents(gigInput),
                    new ActionRowBuilder().addComponents(sendInput)
                );

                return await interaction.showModal(modal);
            }

            if (customId === 'dashboard_menu_product') {
                const member = interaction.member || await interaction.guild.members.fetch(interaction.user.id);
                if (interaction.guild.ownerId !== interaction.user.id && !member.permissions.has('Administrator')) {
                    return interaction.reply({ content: '❌ Anda tidak memiliki izin.', ephemeral: true });
                }

                const select = new StringSelectMenuBuilder()
                    .setCustomId('dashboard_select_product_type')
                    .setPlaceholder('Pilih Product untuk dikelola...')
                    .addOptions(
                        { label: 'Robux Via Login', value: 'LOGIN', emoji: '🟢' },
                        { label: 'Robux Via Send', value: 'SEND', emoji: '📦' },
                        { label: 'Community Payout (14 Hari)', value: 'COPAY', emoji: '🌐' }
                    );

                const row = new ActionRowBuilder().addComponents(select);
                return interaction.reply({ content: 'Silakan pilih Product yang ingin Anda ubah Pricelist-nya:', components: [row], ephemeral: true });
            }

            if (customId === 'dashboard_qris') {
                const member = interaction.member || await interaction.guild.members.fetch(interaction.user.id);
                if (interaction.guild.ownerId !== interaction.user.id && !member.permissions.has('Administrator')) {
                    return interaction.reply({ content: '❌ Anda tidak memiliki izin.', ephemeral: true });
                }

                try {
                    const dm = await interaction.user.createDM();
                    await interaction.reply({ content: '📩 Saya sudah mengirim instruksi upload QRIS lewat DM.', ephemeral: true });
                    await dm.send('Silakan kirim **1 file gambar QRIS** di DM ini dalam 15 menit. File lama akan diganti otomatis.');

                    const collected = await dm.awaitMessages({
                        filter: message => message.author.id === interaction.user.id && message.attachments.size > 0,
                        max: 1,
                        time: 900000
                    });
                    const message = collected.first();
                    const attachment = message?.attachments.first();
                    if (!attachment) return dm.send('❌ Upload QRIS dibatalkan atau waktu habis.');

                    const response = await axios.get(attachment.url, { responseType: 'arraybuffer' });
                    const downloadedType = response.headers['content-type'] || '';
                    if (!isImageAttachment(attachment) && !downloadedType.startsWith('image/')) {
                        return dm.send('❌ File yang dikirim bukan gambar. Silakan upload QRIS dalam format PNG, JPG, JPEG, atau WEBP.');
                    }
                    const configService = require('../services/configService');
                    const qrisBuffer = Buffer.from(response.data);
                    const mimeType = downloadedType.startsWith('image/') ? downloadedType : (attachment.contentType || 'image/jpeg');

                    await configService.updateQris(qrisBuffer, mimeType, interaction.user.tag, interaction.user.id);
                    await dm.send('✅ QRIS berhasil diganti dan disimpan permanen di database. Order baru akan memakai QRIS terbaru.');
                } catch (err) {
                    logger.error('[Dashboard] Error replacing QRIS:', err);
                    if (!interaction.replied && !interaction.deferred) {
                        return interaction.reply({ content: '❌ Gagal mengganti QRIS.', ephemeral: true });
                    }
                }
                return;
            }

            if (customId === 'dashboard_menu_gig') {
                const member = interaction.member || await interaction.guild.members.fetch(interaction.user.id);
                if (interaction.guild.ownerId !== interaction.user.id && !member.permissions.has('Administrator')) {
                    return interaction.reply({ content: '❌ Anda tidak memiliki izin.', ephemeral: true });
                }

                const configService = require('../services/configService');
                const config = await configService.getGlobalConfig();

                const modal = new ModalBuilder()
                    .setCustomId('modal_gig_config')
                    .setTitle('GIG Config (Gift In Game)');

                const rateInput = new TextInputBuilder()
                    .setCustomId('input_gig_rate_global')
                    .setLabel('Rate GIG Reg Global')
                    .setStyle(TextInputStyle.Short)
                    .setValue((config.gigRateGlobal || config.gigRate || 90).toString())
                    .setRequired(true);

                const indoRateInput = new TextInputBuilder()
                    .setCustomId('input_gig_rate_indo')
                    .setLabel('Rate GIG Reg Indo')
                    .setStyle(TextInputStyle.Short)
                    .setValue((config.gigRateIndo || config.gigRate || 95).toString())
                    .setRequired(true);

                modal.addComponents(
                    new ActionRowBuilder().addComponents(rateInput),
                    new ActionRowBuilder().addComponents(indoRateInput)
                );

                return await interaction.showModal(modal);
            }

            if (customId === 'dashboard_limited_menu') {
                const member = interaction.member || await interaction.guild.members.fetch(interaction.user.id);
                if (interaction.guild.ownerId !== interaction.user.id && !member.permissions.has('Administrator')) {
                    return interaction.reply({ content: '❌ Anda tidak memiliki izin.', ephemeral: true });
                }

                const configService = require('../services/configService');
                const config = await configService.getGlobalConfig();
                const limitedStatus = config.products?.limited_item?.status || 'OPEN';

                const embed = new EmbedBuilder()
                    .setTitle('💎 Limited Management')
                    .setDescription('Silakan kelola konfigurasi Limited Item di bawah ini.\n\n`Status:` ' + (limitedStatus === 'OPEN' ? '🟢 OPEN' : '🔴 CLOSE'))
                    .setColor('#0099ff');

                const row = new ActionRowBuilder().addComponents(
                    new ButtonBuilder().setCustomId('limited_toggle_status').setLabel(`Toggle Status (Sekarang ${limitedStatus})`).setStyle(limitedStatus === 'OPEN' ? ButtonStyle.Success : ButtonStyle.Danger),
                    new ButtonBuilder().setCustomId('limited_sync_panel').setLabel('🔄 Deploy / Sync Panel').setStyle(ButtonStyle.Secondary)
                );

                return interaction.reply({ embeds: [embed], components: [row], ephemeral: true });
            }

            if (customId === 'limited_sync_panel') {
                await interaction.deferReply({ ephemeral: true });
                const limitedItemService = require('../services/limitedItemService');
                await limitedItemService.syncLimitedPanel(interaction.client);
                return interaction.editReply('✅ Panel Limited Item berhasil di-deploy / sync ke channel Limited.');
            }

            if (customId === 'limited_toggle_status') {
                await interaction.deferUpdate();
                const configService = require('../services/configService');
                const config = await configService.getGlobalConfig();
                const newStatus = config.products?.limited_item?.status === 'OPEN' ? 'CLOSE' : 'OPEN';
                await configService.toggleLimitedStatus(newStatus, interaction.user.username, interaction.user.id);
                
                const dashboardService = require('../services/dashboardService');
                await dashboardService.syncDashboard(interaction.client);
                const voiceStatusService = require('../services/voiceStatusService');
                voiceStatusService.updateAllVoiceStatuses(interaction.client);
                
                return interaction.editReply({ content: `✅ Status Limited Item berhasil diubah menjadi ${newStatus}.`, embeds: [], components: [] });
            }

            if (customId === 'dashboard_menu_mm') {
                const member = interaction.member || await interaction.guild.members.fetch(interaction.user.id);
                if (interaction.guild.ownerId !== interaction.user.id && !member.permissions.has('Administrator')) {
                    return interaction.reply({ content: '❌ Anda tidak memiliki izin.', ephemeral: true });
                }

                const configService = require('../services/configService');
                const config = await configService.getGlobalConfig();
                const mmStatus = config.products?.mm_rekber?.status || 'OPEN';

                const embed = new EmbedBuilder()
                    .setTitle('🛡️ MM Management')
                    .setDescription('Silakan kelola konfigurasi MM / Rekber di bawah ini.\n\n`Status:` ' + (mmStatus === 'OPEN' ? '🟢 OPEN' : '🔴 CLOSE'))
                    .setColor('#0099ff');

                const row = new ActionRowBuilder().addComponents(
                    new ButtonBuilder().setCustomId('mm_manage_fee').setLabel('📝 Kelola Daftar Fee').setStyle(ButtonStyle.Primary),
                    new ButtonBuilder().setCustomId('mm_toggle_status').setLabel(`Toggle Status (Sekarang ${mmStatus})`).setStyle(mmStatus === 'OPEN' ? ButtonStyle.Success : ButtonStyle.Danger),
                    new ButtonBuilder().setCustomId('mm_sync_panel').setLabel('🔄 Deploy / Sync Panel').setStyle(ButtonStyle.Secondary)
                );

                return interaction.reply({ embeds: [embed], components: [row], ephemeral: true });
            }

            if (customId === 'mm_sync_panel') {
                await interaction.deferReply({ ephemeral: true });
                const mmRekberService = require('../services/mmRekberService');
                await mmRekberService.syncMMPanel(interaction.client);
                return interaction.editReply('✅ Panel MM berhasil di-deploy / sync ke channel MM.');
            }

            if (customId === 'mm_toggle_status') {
                await interaction.deferUpdate();
                const configService = require('../services/configService');
                const config = await configService.getGlobalConfig();
                const newStatus = config.products?.mm_rekber?.status === 'OPEN' ? 'CLOSE' : 'OPEN';
                await configService.toggleMMStatus(newStatus, interaction.user.username, interaction.user.id);
                
                // Refresh dashboard message
                const dashboardService = require('../services/dashboardService');
                await dashboardService.syncDashboard(interaction.client);
                const voiceStatusService = require('../services/voiceStatusService');
                voiceStatusService.updateAllVoiceStatuses(interaction.client);
                
                return interaction.editReply({ content: `✅ Status MM berhasil diubah menjadi ${newStatus}.`, embeds: [], components: [] });
            }

            if (customId === 'mm_manage_fee') {
                // Return a select menu to either create new fee or edit existing
                const configService = require('../services/configService');
                const fees = await configService.getMMFees();

                const select = new StringSelectMenuBuilder()
                    .setCustomId('mm_fee_select_action')
                    .setPlaceholder('Pilih aksi...')
                    .addOptions(
                        { label: '➕ Tambah Fee Baru', value: 'create_new', description: 'Buat rentang fee baru', emoji: '➕' }
                    );

                fees.forEach(f => {
                    const minStr = `Rp${f.minAmount.toLocaleString('id-ID')}`;
                    const maxStr = f.maxAmount >= 999999999 ? 'Ke Atas' : `Rp${f.maxAmount.toLocaleString('id-ID')}`;
                    select.addOptions({
                        label: `Edit: ${minStr} - ${maxStr}`,
                        description: `Fee: Rp${f.fee.toLocaleString('id-ID')}`,
                        value: f._id.toString()
                    });
                });

                const row = new ActionRowBuilder().addComponents(select);
                return interaction.reply({ content: 'Pilih Fee yang ingin diedit, atau buat baru:', components: [row], ephemeral: true });
            }

            // Toggle Product Status Buttons
            if (customId === 'toggle_robux_login' || customId === 'toggle_robux_send' || customId === 'toggle_gift_in_game' || customId === 'toggle_copay') {
                const member = await interaction.guild.members.fetch(interaction.user.id);
                const isOwner = interaction.guild.ownerId === interaction.user.id;
                const isAdmin = member.permissions.has('Administrator');
                
                if (!isOwner && !isAdmin) {
                    return interaction.reply({ content: '❌ Anda tidak memiliki izin untuk mengelola Dashboard.', ephemeral: true });
                }

                await interaction.deferUpdate();
                
                const setting = await getStoreSetting();
                if (!setting.products) {
                    setting.products = {
                        robux_login: { enabled: true },
                        robux_send: { enabled: true },
                        gift_in_game: { enabled: true },
                        copay: { enabled: true }
                    };
                }

                if (customId === 'toggle_robux_login') {
                    setting.products.robux_login.enabled = !setting.products.robux_login.enabled;
                } else if (customId === 'toggle_robux_send') {
                    setting.products.robux_send.enabled = !setting.products.robux_send.enabled;
                } else if (customId === 'toggle_gift_in_game') {
                    setting.products.gift_in_game.enabled = !setting.products.gift_in_game.enabled;
                } else if (customId === 'toggle_copay') {
                    if (!setting.products.copay) setting.products.copay = { enabled: true };
                    setting.products.copay.enabled = !setting.products.copay.enabled;
                }

                setting.updatedBy = interaction.user.username;
                setting.markModified('products');
                await setting.save();

                // Update Voice Status
                const voiceStatusService = require('../services/voiceStatusService');
                voiceStatusService.updateAllVoiceStatuses(interaction.client);

                const newDashboard = await buildDashboardMessage(interaction.client);
                await interaction.editReply({ embeds: newDashboard.embeds, components: newDashboard.components });
                return;
            }

            // Refresh Server Handler
            if (customId === 'dashboard_refresh_server') {
                const member = await interaction.guild.members.fetch(interaction.user.id);
                const isOwner = interaction.guild.ownerId === interaction.user.id;
                const isAdmin = member.permissions.has('Administrator');
                
                if (!isOwner && !isAdmin) {
                    return interaction.reply({ content: '❌ Anda tidak memiliki permission untuk melakukan refresh server.', ephemeral: true });
                }

                await interaction.reply({ content: '⏳ Refreshing Server...', ephemeral: true });

                try {
                    const configService = require('../services/configService');
                    if (configService.getProductPackages) {
                        await configService.getProductPackages('visend', true);
                        await configService.getProductPackages('vilog', true);
                        await configService.getProductPackages('gig', true);
                        await configService.getProductPackages('copay', true);
                        await configService.getProductPackages('custom', true);
                    }
                    if (configService.getMMFees) {
                        await configService.getMMFees(true);
                    }
                    if (configService.getGlobalConfig) {
                        const guildId = process.env.GUILD_ID || interaction.guild.id;
                        await configService.getGlobalConfig(guildId, true);
                    }

                    // Sync Voice Status
                    const voiceStatusService = require('../services/voiceStatusService');
                    if (voiceStatusService.updateAllVoiceStatuses && interaction.client) {
                        voiceStatusService.updateAllVoiceStatuses(interaction.client);
                    }
                    
                    // Sync Panels
                    const robuxService = require('../services/robuxService');
                    if (robuxService.syncVisendPanel) await robuxService.syncVisendPanel(interaction.client);
                    if (robuxService.syncVilogPanel) await robuxService.syncVilogPanel(interaction.client);
                    if (robuxService.syncGigPanel) await robuxService.syncGigPanel(interaction.client);
                    const copayService = require('../services/copayService');
                    if (copayService.syncCopayPanel) await copayService.syncCopayPanel(interaction.client);
                    
                    // Sync Dashboard itself
                    const dashboardService = require('../services/dashboardService');
                    await dashboardService.syncDashboard(interaction.client);
                    
                    await interaction.editReply({
                        content: `🔄 **Server Refresh**\n\n✅ Configuration synced\n✅ Product Panels synced\n✅ Voice Status synced\n✅ Store Status synced\n\nRefresh completed successfully. Bot tetap online tanpa perlu restart.`
                    });
                } catch (err) {
                    const logger = require('../utils/logger');
                    logger.error('[Dashboard] Error during server refresh:', err);
                    await interaction.editReply({ content: '❌ Refresh Server gagal. Hubungi Developer.' });
                }
                return;
            }

            // Cancel Busy Warn
            if (customId === 'cancel_order_warn') {
                return interaction.update({ content: '❌ Pesanan dibatalkan.', embeds: [], components: [] });
            }


            // Static Verification Button
            if (customId === 'verify_btn') {
                const modal = new ModalBuilder()
                    .setCustomId('verify_modal')
                    .setTitle('Verifikasi Akun Roblox');

                const usernameInput = new TextInputBuilder()
                    .setCustomId('roblox_username')
                    .setLabel('Masukkan Username Roblox Anda')
                    .setStyle(TextInputStyle.Short)
                    .setRequired(true)
                    .setMinLength(3)
                    .setMaxLength(20);

                modal.addComponents(new ActionRowBuilder().addComponents(usernameInput));
                return await interaction.showModal(modal);
            }

            // Order Robux Via Login Button Trigger
            
            // ==========================================
            // VERIFICATION SYSTEM HANDLERS
            // ==========================================
            if (customId === 'verify_start') {
                const verificationService = require('../services/verificationService');
                return verificationService.startVerification(interaction);
            }
            // ==========================================

            // ==========================================
            // COPAY BUTTON HANDLERS
            // ==========================================

            // Button: 🌐 Join Community (sends DM with community links)
            if (customId === 'copay_join_community') {
                const existing = await CopayEligibility.findOne({ discordId: interaction.user.id });
                if (existing) {
                    const unixEligible = Math.floor(existing.eligibleAt.getTime() / 1000);
                    if (existing.status === 'eligible') {
                        return interaction.reply({ content: '✅ Anda sudah **Eligible**! Silakan langsung tekan tombol **🛒 Order Payout**.', ephemeral: true });
                    }
                    return interaction.reply({ content: `⏳ Timer Eligibility Anda sudah berjalan.\n🎯 Eligible pada: <t:${unixEligible}:F> (<t:${unixEligible}:R>)`, ephemeral: true });
                }

                const dmEmbed = new EmbedBuilder()
                    .setTitle('🌐 JOIN COMMUNITY ROBLOX')
                    .setDescription(
                        'Silakan bergabung ke **SELURUH** komunitas Roblox LyraBlox berikut:\n\n' +
                        '1️⃣ https://www.roblox.com/share/g/628192083\n' +
                        '2️⃣ https://www.roblox.com/share/g/354576018\n' +
                        '3️⃣ https://www.roblox.com/share/g/196386723\n' +
                        '4️⃣ https://www.roblox.com/share/g/1061172752\n\n' +
                        '━━━━━━━━━━━━━━━━━━━━━━\n\n' +
                        'Setelah Anda bergabung ke **seluruh** Community di atas, tekan tombol di bawah ini untuk mengkonfirmasi.'
                    )
                    .setColor('#3498db');
                
                const dmRow = new ActionRowBuilder().addComponents(
                    new ButtonBuilder()
                        .setCustomId('copay_confirm_joined')
                        .setLabel('✅ Saya Sudah Join')
                        .setStyle(ButtonStyle.Success)
                );
                
                try {
                    await interaction.user.send({ embeds: [dmEmbed], components: [dmRow] });
                    return interaction.reply({ content: '✅ Silakan cek **DM** Anda untuk melanjutkan proses Join Community.', ephemeral: true });
                } catch (err) {
                    return interaction.reply({ content: '❌ Gagal mengirim DM. Pastikan setting DM Anda terbuka untuk server ini.', ephemeral: true });
                }
            }

            // Button: ✅ Saya Sudah Join (in DM — opens modal for Roblox username)
            if (customId === 'copay_confirm_joined') {
                const existing = await CopayEligibility.findOne({ discordId: interaction.user.id });
                if (existing) {
                    const unixEligible = Math.floor(existing.eligibleAt.getTime() / 1000);
                    return interaction.reply({ content: `❌ Timer Eligibility Anda sudah berjalan.\n🎯 Eligible pada: <t:${unixEligible}:F> (<t:${unixEligible}:R>)`, ephemeral: true });
                }

                const modal = new ModalBuilder()
                    .setCustomId('copay_username_modal')
                    .setTitle('Konfirmasi Username Roblox');
                
                const usernameInput = new TextInputBuilder()
                    .setCustomId('roblox_username')
                    .setLabel('Username Roblox')
                    .setPlaceholder('Masukkan Username Roblox Anda...')
                    .setStyle(TextInputStyle.Short)
                    .setRequired(true);
                
                modal.addComponents(new ActionRowBuilder().addComponents(usernameInput));
                return interaction.showModal(modal);
            }

            // Button: 📊 Cek Status Eligibility
            if (customId === 'copay_check_status') {
                const doc = await CopayEligibility.findOne({ discordId: interaction.user.id });
                if (!doc) {
                    return interaction.reply({ content: '❌ Anda belum memulai Eligibility. Silakan tekan tombol **🌐 Join Community** terlebih dahulu.', ephemeral: true });
                }

                const unixStart = Math.floor(doc.startedAt.getTime() / 1000);
                const unixEligible = Math.floor(doc.eligibleAt.getTime() / 1000);
                const now = new Date();
                const elapsed = Math.max(0, Math.floor((now - doc.startedAt) / (1000 * 60 * 60 * 24)));
                const progressDays = Math.min(elapsed, 14);

                let statusEmoji, statusText;
                if (doc.status === 'eligible') {
                    statusEmoji = '🟢';
                    statusText = 'Eligible';
                } else {
                    statusEmoji = '🟡';
                    statusText = 'Waiting';
                }

                const statusEmbed = new EmbedBuilder()
                    .setTitle('⏳ ROBUX COMMUNITY ELIGIBILITY')
                    .setDescription(
                        `👤 **Roblox Username**\n${doc.robloxUsername}\n\n` +
                        `📅 **Mulai Perhitungan**\n<t:${unixStart}:F> (<t:${unixStart}:R>)\n\n` +
                        `🎯 **Eligible Pada**\n<t:${unixEligible}:F> (<t:${unixEligible}:R>)\n\n` +
                        `━━━━━━━━━━━━━━━━━━━━━━\n` +
                        `**Progress**\n` +
                        `Status: ${statusEmoji} ${statusText}\n` +
                        `Progress: ${progressDays} / 14 Hari`
                    )
                    .setColor(doc.status === 'eligible' ? '#2ecc71' : '#f1c40f')
                    .setFooter({ text: doc.status === 'eligible' ? 'Anda sudah dapat melakukan order!' : 'Bot akan memberi tahu Anda secara otomatis ketika telah memenuhi syarat.' });

                try {
                    await interaction.user.send({ embeds: [statusEmbed] });
                    return interaction.reply({ content: '✅ Status Eligibility telah dikirim ke **DM** Anda.', ephemeral: true });
                } catch (err) {
                    return interaction.reply({ embeds: [statusEmbed], ephemeral: true });
                }
            }

            // Button: 🛒 Order Payout (checks eligible role)
            if (customId === 'copay_order_now') {
                await interaction.deferReply({ ephemeral: true });
                const setting = await getStoreSetting();
                if (setting.products && setting.products.copay && !setting.products.copay.enabled) {
                    return interaction.editReply({ content: '❌ Fitur Payout sedang ditutup sementara karena rawan terbanned. Silakan coba lagi nanti.' });
                }

                const ELIGIBLE_ROLE_ID = '1534989509857509426';
                const member = interaction.member;
                const hasRole = member && member.roles && member.roles.cache.has(ELIGIBLE_ROLE_ID);

                if (!hasRole) {
                    const embed = new EmbedBuilder()
                        .setDescription(
                            '━━━━━━━━━━━━━━━━━━\n\n' +
                            '❌ **Anda belum memenuhi syarat.**\n\n' +
                            'Silakan bergabung ke seluruh Community Roblox dan tunggu minimal 14 Hari.\n\n' +
                            '━━━━━━━━━━━━━━━━━━'
                        )
                        .setColor('#e74c3c');
                    return interaction.editReply({ embeds: [embed] });
                }

                const configService = require('../services/configService');
                const packages = await configService.getProductPackages('copay');
                if (packages.length === 0) {
                    return interaction.editReply({ content: '❌ Paket Robux (Copay) saat ini sedang kosong.' });
                }

                const { StringSelectMenuBuilder, StringSelectMenuOptionBuilder } = require('discord.js');
                const selectMenu = new StringSelectMenuBuilder()
                    .setCustomId('copay_select_package')
                    .setPlaceholder('Pilih paket yang ingin dibeli...');

                packages.forEach(pkg => {
                    selectMenu.addOptions(
                        new StringSelectMenuOptionBuilder()
                            .setLabel(`${pkg.amount} Robux`)
                            .setDescription(`Harga: Rp ${pkg.price.toLocaleString('id-ID')}`)
                            .setValue(`${pkg._id}:${pkg.amount}:${pkg.price}`)
                    );
                });

                const row = new ActionRowBuilder().addComponents(selectMenu);
                return interaction.editReply({ content: 'Silakan pilih paket Community Payout (14 Hari) yang ingin Anda beli:', components: [row] });
            }

            if (customId === 'vilog_order_now') {
                await interaction.deferReply({ ephemeral: true });
                const check = await handleOrderClick('vilog', true);
                if (check !== 'proceed') return;
                try {
                    const configService = require('../services/configService');
                    const packages = await configService.getProductPackages('vilog');
                    if (packages.length === 0) {
                        return interaction.editReply({ content: '❌ Saat ini belum ada paket Robux Vilog yang aktif di database.' });
                    }

                    const select = new StringSelectMenuBuilder()
                        .setCustomId('vilog_select_package')
                        .setPlaceholder('Pilih Paket Robux');

                    packages.forEach(pkg => {
                        if (pkg.amount === 0) return;
                        select.addOptions(
                            new StringSelectMenuOptionBuilder()
                                .setLabel(`${pkg.amount.toLocaleString('id-ID')} Robux`)
                                .setDescription(`Harga: Rp ${pkg.price.toLocaleString('id-ID')}`)
                                .setValue(`${pkg.amount}:${pkg.price}`)
                        );
                    });

                    select.addOptions(
                        new StringSelectMenuOptionBuilder()
                            .setLabel('ROBLOX PLUS')
                            .setDescription('Harga: Rp 110.000')
                            .setValue('plus:110000')
                    );

                    const row = new ActionRowBuilder().addComponents(select);
                    return await interaction.editReply({ content: 'Silakan pilih paket Robux yang ingin Anda beli:', components: [row] });
                } catch (err) {
                    logger.error('[InteractionCreate] Error loading Vilog packages:', err);
                    return interaction.editReply({ content: '❌ Gagal memuat daftar paket Robux.' }).catch(() => {});
                }
            }

            // Order Robux Via Send Button Trigger
            if (customId === 'visend_order_now') {
                try {
                    await interaction.deferReply({ ephemeral: true });
                } catch(e) {
                    return;
                }
                const check = await handleOrderClick('visend', true);
                if (check !== 'proceed') return;
                try {
                    const configService = require('../services/configService');
                    const packages = await configService.getProductPackages('visend');
                    if (packages.length === 0) {
                        return interaction.editReply({ content: '❌ Saat ini belum ada paket Robux Visend yang aktif di database.' });
                    }

                    const select = new StringSelectMenuBuilder()
                        .setCustomId('visend_select_package')
                        .setPlaceholder('Pilih Paket Robux');

                    const seenValues = new Set();
                    packages
                        .slice()
                        .sort((a, b) => Number(a.amount) - Number(b.amount))
                        .forEach(pkg => {
                            const label = pkg.label || `${pkg.amount.toLocaleString('id-ID')} Robux`;
                            const value = `${pkg.amount}:${pkg.price}`;
                            if (seenValues.has(value)) return;
                            seenValues.add(value);
                            select.addOptions(
                                new StringSelectMenuOptionBuilder()
                                    .setLabel(label)
                                    .setDescription(`Harga: Rp ${pkg.price.toLocaleString('id-ID')}`)
                                    .setValue(value)
                            );
                        });

                    const row = new ActionRowBuilder().addComponents(select);
                    return await interaction.editReply({ content: 'Silakan pilih paket Robux yang ingin Anda beli:', components: [row] });
                } catch (err) {
                    logger.error('[InteractionCreate] Error loading Visend packages:', err);
                    return interaction.editReply({ content: '❌ Gagal memuat daftar paket Robux.' }).catch(() => {});
                }
            }

            // Order Gift In Game (GIG) Button Trigger
            if (customId === 'gig_check_price') {
                const modal = new ModalBuilder()
                    .setCustomId('gig_modal_check_price')
                    .setTitle('Cek Harga Gift In Game');

                const amountInput = new TextInputBuilder()
                    .setCustomId('gig_check_amount')
                    .setLabel('Total Robux')
                    .setPlaceholder('Contoh: 1500')
                    .setStyle(TextInputStyle.Short)
                    .setRequired(true);

                modal.addComponents(
                    new ActionRowBuilder().addComponents(amountInput)
                );

                try {
                    return await interaction.showModal(modal);
                } catch (e) {
                    if (e.code === 10062 || e.code === 40060) return;
                    logger.error('[InteractionCreate] Error opening GIG price check modal:', e);
                }
            }

            if (customId === 'gig_order_now' || customId === 'gig_order_global' || customId === 'gig_order_indo') {
                const modal = new ModalBuilder()
                    .setCustomId(`gig_modal_order:${customId === 'gig_order_indo' ? 'indo' : 'global'}`)
                    .setTitle(`Order GIG Reg ${customId === 'gig_order_indo' ? 'Indo' : 'Global'}`);

                const gameLinkInput = new TextInputBuilder()
                    .setCustomId('gig_game_link')
                    .setLabel('Nama / Link Map Roblox')
                    .setPlaceholder('Contoh: Pet Simulator 99 atau https://...')
                    .setStyle(TextInputStyle.Short)
                    .setRequired(true);

                const gamepassNameInput = new TextInputBuilder()
                    .setCustomId('gig_gamepass_name')
                    .setLabel('Nama Gamepass')
                    .setPlaceholder('Contoh: VIP Gamepass')
                    .setStyle(TextInputStyle.Short)
                    .setRequired(true);

                const amountInput = new TextInputBuilder()
                    .setCustomId('gig_robux_amount')
                    .setLabel('Jumlah Robux (harga asli bukan roblox plus)')
                    .setPlaceholder('Contoh: 500')
                    .setStyle(TextInputStyle.Short)
                    .setRequired(true);

                const usernameInput = new TextInputBuilder()
                    .setCustomId('roblox_username')
                    .setLabel('Username Roblox (Tujuan)')
                    .setPlaceholder('Masukkan username Roblox tujuan Gift')
                    .setStyle(TextInputStyle.Short)
                    .setRequired(true);

                modal.addComponents(
                    new ActionRowBuilder().addComponents(gameLinkInput),
                    new ActionRowBuilder().addComponents(gamepassNameInput),
                    new ActionRowBuilder().addComponents(amountInput),
                    new ActionRowBuilder().addComponents(usernameInput)
                );

                try {
                    return await interaction.showModal(modal);
                } catch (e) {
                    if (e.code === 10062 || e.code === 40060) return;
                    console.error('Error showing GIG modal:', e);
                }
            }

            if (customId === 'btn_mm_order') {
                const mmRekberService = require('../services/mmRekberService');
                const replyData = await mmRekberService.generateFeeSelectMenu();
                return await interaction.reply(replyData);
            }

            if (customId === 'btn_limited_order') {
                const configService = require('../services/configService');
                const config = await configService.getGlobalConfig();
                const limitedStatus = config.products?.limited_item?.status || 'OPEN';

                if (limitedStatus === 'CLOSE') {
                    const closeEmbed = new EmbedBuilder()
                        .setColor('#ef4444')
                        .setDescription('🔴 **Store Sedang Tutup**\n\nMohon maaf.\nProduk Limited Item sedang tidak menerima pesanan.\n\nSilakan kembali lagi ketika produk telah dibuka.');
                    return await interaction.reply({ embeds: [closeEmbed], ephemeral: true });
                }

                const modal = new ModalBuilder()
                    .setCustomId('modal_limited_order')
                    .setTitle('Form Limited Item');

                const usernameInput = new TextInputBuilder()
                    .setCustomId('limited_username')
                    .setLabel('Username Roblox')
                    .setStyle(TextInputStyle.Short)
                    .setRequired(true);

                const itemInput = new TextInputBuilder()
                    .setCustomId('limited_item_name')
                    .setLabel('Nama Limited Item')
                    .setPlaceholder('Contoh: Dominus, Valkyrie')
                    .setStyle(TextInputStyle.Short)
                    .setRequired(true);

                const priceInput = new TextInputBuilder()
                    .setCustomId('limited_price')
                    .setLabel('Harga (Rp)')
                    .setPlaceholder('Contoh: 35000000')
                    .setStyle(TextInputStyle.Short)
                    .setRequired(true);

                const notesInput = new TextInputBuilder()
                    .setCustomId('limited_notes')
                    .setLabel('Catatan Tambahan')
                    .setStyle(TextInputStyle.Paragraph)
                    .setRequired(false);

                modal.addComponents(
                    new ActionRowBuilder().addComponents(usernameInput),
                    new ActionRowBuilder().addComponents(itemInput),
                    new ActionRowBuilder().addComponents(priceInput),
                    new ActionRowBuilder().addComponents(notesInput)
                );

                return await interaction.showModal(modal);
            }

            if (customId === 'continue_order_vilog') {
                await interaction.deferUpdate();
                const setting = await getStoreSetting();
                if (setting.products && !setting.products.robux_login.enabled) {
                    return interaction.editReply({ content: '❌ Mohon maaf, layanan ini sedang tidak menerima pesanan.', embeds: [], components: [] });
                }
                try {
                    const configService = require('../services/configService');
                    const packages = await configService.getProductPackages('vilog');
                    if (packages.length === 0) {
                        return interaction.editReply({ content: '❌ Saat ini belum ada paket Robux Vilog yang aktif di database.', embeds: [], components: [] });
                    }

                    const select = new StringSelectMenuBuilder()
                        .setCustomId('vilog_select_package')
                        .setPlaceholder('Pilih Paket Robux');

                    packages.forEach(pkg => {
                        select.addOptions(
                            new StringSelectMenuOptionBuilder()
                                .setLabel(`${pkg.amount.toLocaleString('id-ID')} Robux`)
                                .setDescription(`Harga: Rp ${pkg.price.toLocaleString('id-ID')}`)
                                .setValue(`${pkg.amount}:${pkg.price}`)
                        );
                    });

                    const row = new ActionRowBuilder().addComponents(select);
                    return await interaction.editReply({ content: 'Silakan pilih paket Robux yang ingin Anda beli:', components: [row] });
                } catch (err) {
                    logger.error('[InteractionCreate] Error loading Vilog packages:', err);
                    return interaction.editReply({ content: '❌ Gagal memuat daftar paket Robux.', embeds: [], components: [] }).catch(() => {});
                }
            }
            if (customId === 'continue_order_visend') {
                await interaction.deferUpdate();
                const setting = await getStoreSetting();
                if (setting.products && !setting.products.robux_send.enabled) {
                    return interaction.editReply({ content: '❌ Mohon maaf, layanan ini sedang tidak menerima pesanan.', embeds: [], components: [] });
                }
                try {
                    const configService = require('../services/configService');
                    const packages = await configService.getProductPackages('visend');
                    if (packages.length === 0) {
                        return interaction.editReply({ content: '❌ Saat ini belum ada paket Robux Visend yang aktif di database.', embeds: [], components: [] });
                    }

                    const select = new StringSelectMenuBuilder()
                        .setCustomId('visend_select_package')
                        .setPlaceholder('Pilih Paket Robux');

                    const seenValues = new Set();
                    packages
                        .slice()
                        .sort((a, b) => Number(a.amount) - Number(b.amount))
                        .forEach(pkg => {
                            const label = pkg.label || `${pkg.amount.toLocaleString('id-ID')} Robux`;
                            const value = `${pkg.amount}:${pkg.price}`;
                            if (seenValues.has(value)) return;
                            seenValues.add(value);
                            select.addOptions(
                                new StringSelectMenuOptionBuilder()
                                    .setLabel(label)
                                    .setDescription(`Harga: Rp ${pkg.price.toLocaleString('id-ID')}`)
                                    .setValue(value)
                            );
                        });

                    const row = new ActionRowBuilder().addComponents(select);
                    return await interaction.editReply({ content: 'Silakan pilih paket Robux yang ingin Anda beli:', components: [row] });
                } catch (err) {
                    logger.error('[InteractionCreate] Error loading Visend packages:', err);
                    return interaction.editReply({ content: '❌ Gagal memuat daftar paket Robux.', embeds: [], components: [] }).catch(() => {});
                }
            }
            if (customId === 'continue_order_gig') {
                const modal = new ModalBuilder()
                    .setCustomId('gig_modal_order')
                    .setTitle('Order Gift In Game');

                const gameLinkInput = new TextInputBuilder()
                    .setCustomId('gig_game_link')
                    .setLabel('Nama / Link Map Roblox')
                    .setPlaceholder('Contoh: Pet Simulator 99 atau https://...')
                    .setStyle(TextInputStyle.Short)
                    .setRequired(true);

                const gamepassNameInput = new TextInputBuilder()
                    .setCustomId('gig_gamepass_name')
                    .setLabel('Nama Gamepass')
                    .setPlaceholder('Contoh: VIP Gamepass')
                    .setStyle(TextInputStyle.Short)
                    .setRequired(true);

                const amountInput = new TextInputBuilder()
                    .setCustomId('gig_robux_amount')
                    .setLabel('Jumlah Robux (harga asli bukan roblox plus)')
                    .setPlaceholder('Contoh: 500')
                    .setStyle(TextInputStyle.Short)
                    .setRequired(true);

                const usernameInput = new TextInputBuilder()
                    .setCustomId('roblox_username')
                    .setLabel('Username Roblox (Tujuan)')
                    .setPlaceholder('Masukkan username Roblox tujuan Gift')
                    .setStyle(TextInputStyle.Short)
                    .setRequired(true);

                modal.addComponents(
                    new ActionRowBuilder().addComponents(gameLinkInput),
                    new ActionRowBuilder().addComponents(gamepassNameInput),
                    new ActionRowBuilder().addComponents(amountInput),
                    new ActionRowBuilder().addComponents(usernameInput)
                );

                return await interaction.showModal(modal);
            }

            // Dynamic Product Buy Button
            if (customId.startsWith('buy_product_')) {
                const productId = customId.replace('buy_product_', '');
                try {
                    const product = await Product.findById(productId);
                    if (!product || !product.active) {
                        return interaction.reply({ content: '❌ Produk tidak ditemukan atau sudah tidak aktif.', ephemeral: true });
                    }

                    const modal = new ModalBuilder()
                        .setCustomId(`submit_product_buy:${productId}`)
                        .setTitle(`Beli ${product.name}`);

                    // Dynamically build fields
                    const rows = [];
                    for (const field of product.fields) {
                        const input = new TextInputBuilder()
                            .setCustomId(field.customId)
                            .setLabel(field.label)
                            .setPlaceholder(field.placeholder || '')
                            .setStyle(field.style === 'PARAGRAPH' ? TextInputStyle.Paragraph : TextInputStyle.Short)
                            .setRequired(field.required ?? true);

                        rows.push(new ActionRowBuilder().addComponents(input));
                    }

                    modal.addComponents(rows);
                    return await interaction.showModal(modal);
                } catch (err) {
                    logger.error('[InteractionCreate] Error preparing dynamic buy modal:', err);
                    return interaction.reply({ content: '❌ Terjadi kesalahan saat memuat form pembelian.', ephemeral: true });
                }
            }

            // Copy Username Action
            if (customId.startsWith('copy_user_')) {
                const orderId = customId.replace('copy_user_', '');
                await interaction.deferReply({ ephemeral: true });
                const order = await Order.findOne({ orderId });
                if (!order) {
                    return interaction.editReply({ content: '❌ Data pesanan tidak ditemukan.' });
                }
                const username = order.details?.username || order.details?.robloxUsername || order.details?.displayName || '-';
                return interaction.editReply({ content: `\`${username}\`` });
            }

            // Robux Staff Delivery Action (Vilog & Visend)
            
            if (customId.startsWith('vouch_star_')) {
                const parts = customId.split('_');
                const rating = parseInt(parts[2]);
                const orderId = parts.slice(3).join('_');
                
                const order = await Order.findOne({ orderId });
                if (!order) return interaction.reply({ content: '❌ Pesanan tidak ditemukan.', ephemeral: true });
                if (order.status !== 'success') return interaction.reply({ content: '❌ Anda hanya dapat memberikan ulasan untuk pesanan yang telah sukses.', ephemeral: true });
                if (order.reviewGiven) return interaction.reply({ content: '❌ Anda sudah memberikan ulasan untuk pesanan ini.', ephemeral: true });

                const modal = new ModalBuilder()
                    .setCustomId(`vouch_modal_${rating}_${orderId}`)
                    .setTitle(`Ulasan (${rating} Bintang)`);
                
                const commentInput = new TextInputBuilder()
                    .setCustomId('review_comment')
                    .setLabel('💬 Ulasan Anda (Opsional)')
                    .setPlaceholder('Bagikan pengalaman Anda bersama LyraBlox...')
                    .setStyle(TextInputStyle.Paragraph)
                    .setMaxLength(300)
                    .setRequired(false);
                
                modal.addComponents(new ActionRowBuilder().addComponents(commentInput));
                return await interaction.showModal(modal);
            }

            if (customId.startsWith('robux_deliver_') || customId.startsWith('vilog_deliver_')) {
                const orderId = customId.replace('robux_deliver_', '').replace('vilog_deliver_', '');

                // MUST defer immediately to prevent interaction timeout (>3s)
                await interaction.deferReply({ ephemeral: true });

                try {
                    const staffRoleId = await settingsService.get('staff_role_id');
                    const adminRoleId = await settingsService.get('admin_role_id');
                    const ownerRoleId = await settingsService.get('owner_role_id');

                    const isAuthorized = interaction.member.roles.cache.has(staffRoleId) || 
                                         interaction.member.roles.cache.has(adminRoleId) || 
                                         interaction.member.roles.cache.has(ownerRoleId) ||
                                         interaction.member.permissions.has('Administrator');

                    if (!isAuthorized) {
                        return interaction.editReply('❌ Anda tidak memiliki izin untuk memproses pesanan ini.');
                    }
                    // ATOMIC UPDATE: Mengunci transaksi agar tidak terjadi double processing (hanya pending atau paid)
                    let order = await Order.findOneAndUpdate(
                        { orderId, status: { $in: ['pending', 'paid'] } },
                        { $set: { status: 'success' } },
                        { new: true }
                    );

                    if (!order) {
                        const existing = await Order.findOne({ orderId });
                        if (!existing) {
                            return interaction.editReply('❌ Data pesanan tidak ditemukan di database.');
                        } else if (existing.status === 'cancelled') {
                            return interaction.editReply('❌ Pesanan ini telah dibatalkan / dihapus sebelumnya.');
                        } else if (existing.status === 'success') {
                            return interaction.editReply('❌ Pesanan ini sudah diselesaikan sebelumnya.');
                        } else {
                            return interaction.editReply(`❌ Status pesanan tidak valid: ${existing.status}`);
                        }
                    }

                    // Update Voice Status
                    const voiceStatusService = require('../services/voiceStatusService');
                    voiceStatusService.updateAllVoiceStatuses(interaction.client);

                    // Bulk support: Find all other pending orders in this ticket and mark them success too
                    const pendingOrders = await Order.find({ channelId: interaction.channel.id, status: { $in: ['pending', 'paid'] } });
                    if (pendingOrders.length > 0) {
                        await Order.updateMany(
                            { channelId: interaction.channel.id, status: { $in: ['pending', 'paid'] } },
                            { $set: { status: 'success' } }
                        );
                        
                        // We must find ALL orders in this ticket, including the one we just updated to 'success', to get the absolute correct total
                        const allOrdersInTicket = await Order.find({ channelId: interaction.channel.id, status: 'success' });
                        
                        const totalPrice = allOrdersInTicket.reduce((sum, o) => sum + o.price, 0);
                        let totalRobux = allOrdersInTicket.reduce((sum, o) => {
                            let amt = 0;
                            if (o.details) {
                                const pKey = Object.keys(o.details).find(k => k.toLowerCase().includes('amount') || k.toLowerCase().includes('qty') || k.toLowerCase().includes('paket') || k.toLowerCase().includes('robux'));
                                if (pKey) {
                                    const val = o.details[pKey].toString().replace(/[^0-9]/g, '');
                                    amt = parseInt(val, 10) || 0;
                                }
                            }
                            return sum + amt;
                        }, 0);
                        
                        order.price = totalPrice;
                        if (order.details) {
                            order.details.amount = totalRobux;
                            
                            // Also update the specific pKey if it was something else, but ensure amount is definitely set
                            const pKey = Object.keys(order.details).find(k => k.toLowerCase().includes('paket') || k.toLowerCase().includes('qty'));
                            if (pKey && pKey !== 'amount') order.details[pKey] = totalRobux;
                        }
                    }
 
                    // Update ticket message embed inside channel to Success
                    const originalMsg = interaction.message;
                    if (originalMsg && originalMsg.embeds.length > 0) {
                        const oldEmbed = originalMsg.embeds[0];
                        const newEmbed = EmbedBuilder.from(oldEmbed)
                            .setColor('#00ff00');
                        
                        if (oldEmbed.description) {
                            const desc = oldEmbed.description;
                            const updatedDesc = desc.replace(/Status:\s*🟢\s*\*Paid\*/i, 'Status: **✅ Success**')
                                                   .replace(/Status:\s*🟢\s*Paid/i, 'Status: **✅ Success**')
                                                   .replace(/Status:\s*🟡\s*\*Menunggu Pembayaran\*/i, 'Status: **✅ Success**')
                                                   .replace(/Status:\s*🟡\s*Menunggu Pembayaran/i, 'Status: **✅ Success**');
                            newEmbed.setDescription(updatedDesc);
                        }
 
                        if (oldEmbed.fields && oldEmbed.fields.length > 0) {
                            const updatedFields = oldEmbed.fields.map(f => {
                                if (f.name.toLowerCase().includes('status')) {
                                    return { name: f.name, value: '✅ Success', inline: f.inline };
                                }
                                return f;
                            });
                            newEmbed.setFields(updatedFields);
                        }
 
                        const closeBtn = new ActionRowBuilder().addComponents(
                            new ButtonBuilder().setCustomId('ticket_close').setLabel('Close Ticket').setStyle(ButtonStyle.Danger)
                        );
                        await originalMsg.edit({ embeds: [newEmbed], components: [closeBtn] }).catch(() => {});
                    }

                    // Transaction Log — only on Success
                    const logChannelId = await settingsService.get('log_channel_id', '1534624789065498795');
                    const logChannel = logChannelId ? await client.channels.fetch(logChannelId).catch(() => null) : null;
                    if (logChannel) {
                        const customer = await client.users.fetch(order.userId).catch(() => null);
                        const avatarURL = customer ? customer.displayAvatarURL({ dynamic: true, size: 256 }) : client.user.defaultAvatarURL;
                        const gameMapField = interaction.message?.embeds
                            ?.flatMap(embed => embed.fields || [])
                            .find(field => /game\s*\/?\s*map/i.test(field.name));
                        const gameLink = order.details?.gameLink || gameMapField?.value
                            ?.replace(/^```(?:text)?\r?\n?/i, '')
                            .replace(/\r?\n?```$/, '')
                            .trim();

                        // Format time in WIB
                        const now = new Date();
                        const timeStr = now.toLocaleDateString('id-ID', { timeZone: 'Asia/Jakarta', day: '2-digit', month: 'short', year: 'numeric' }) +
                                        '\n' + now.toLocaleTimeString('id-ID', { timeZone: 'Asia/Jakarta', hour: '2-digit', minute: '2-digit', hour12: false }) + ' WIB';

                        const logEmbed = new EmbedBuilder()
                            .setTitle('🧾 Transaction Completed')
                            .setDescription('Pesanan telah berhasil diproses oleh Staff LyraBlox.\n━━━━━━━━━━━━━━━━━━━━━━')
                            .setThumbnail(avatarURL)
                            .addFields(
                                { name: '👤 Customer', value: `<@${order.userId}>`, inline: true },
                                { name: '👨‍💼 Staff', value: `<@${interaction.user.id}>`, inline: true },
                                { name: '\u200b', value: '\u200b', inline: true },
                                { name: '📦 Produk', value: order.productName || 'Robux Via Login', inline: true },
                                ...(order.productName === 'Gift In Game' ? [
                                    { name: '🎮 Game', value: gameLink || '-', inline: true },
                                    { name: '🎁 Gamepass', value: order.details?.gamepassName || '-', inline: true },
                                    { name: '💎 Jumlah', value: `${order.details?.amount || 0} Robux`, inline: true },
                                    { name: '💰 Total', value: `Rp ${order.price.toLocaleString('id-ID')}`, inline: true },
                                    { name: '📌 Status', value: '✅ Success', inline: true },
                                ] : [
                                    { name: '🎁 Paket', value: order.details?.package === 'Custom' ? 'Custom' : `${order.details?.amount || 0} Robux`, inline: true },
                                    ...(order.details?.package === 'Custom' ? [{ name: '💎 Jumlah', value: `${order.details?.amount || 0} Robux`, inline: true }] : [{ name: '\u200b', value: '\u200b', inline: true }]),
                                    { name: '💰 Total', value: `Rp ${order.price.toLocaleString('id-ID')}`, inline: true },
                                    { name: '📌 Status', value: '✅ Success', inline: true },
                                    { name: '\u200b', value: '\u200b', inline: true },
                                ]),
                                { name: '🆔 Order ID', value: `\`${order.orderId}\``, inline: true },
                                { name: '🕒 Waktu', value: timeStr, inline: true },
                                { name: '\u200b', value: '\u200b', inline: true }
                            )
                            .setFooter({ text: 'LyraBlox • Transaction Log' })
                            .setColor('#2ecc71')
                            .setTimestamp();

                        const sentLogMsg = await logChannel.send({ embeds: [logEmbed] }).catch(() => null);
                        
                        // Update Leaderboard
                        try {
                            const leaderboardService = require('../services/leaderboardService');
                            await leaderboardService.addTransaction(order.userId, order.price, sentLogMsg ? sentLogMsg.id : null, sentLogMsg ? sentLogMsg.createdTimestamp : null);
                            await leaderboardService.updateLeaderboard(client);
                            await leaderboardService.updateCustomerTier(client, order.userId);
                            
                            const { triggerLeaderboardUpdate } = require('../scripts/update_leaderboard');
                            triggerLeaderboardUpdate();
                        } catch (err) {
                            logger.error('[InteractionCreate] Error updating leaderboard:', err);
                        }
                    }

                    // Send Customer DM
                    try {
                        const customer = await client.users.fetch(order.userId);
                        if (customer) {
                            const brandingName = await settingsService.get('branding_name', 'LyraBlox');
                            const productNameDisplay = order.productName === 'Gift In Game' ? 'Gift In Game' : (order.productName || 'Robux Via Login');
                            const dmMsg = `🎉 **Pesanan ${productNameDisplay} Anda telah berhasil diproses!**\n\n` +
                                          `📦 **Order ID:** ${order.orderId}\n` +
                                          `💰 **Jumlah:** ${order.details?.amount || 0} Robux\n` +
                                          `💵 **Total Pembayaran:** Rp ${order.price.toLocaleString('id-ID')}\n\n` +
                                          `Terima kasih telah mempercayai **${brandingName}**! ✨`;
                            await customer.send(dmMsg);
                        }
                    } catch (e) {
                        logger.warn(`Failed to DM customer ${order.userId}:`, e.message);
                    }

                    await interaction.editReply('✅ Pesanan berhasil diproses.');
                    const reviewPanel = buildReviewPanel(order.orderId);
                    await interaction.channel.send(reviewPanel);
                    try { const c = await client.users.fetch(order.userId); if(c) await c.send(reviewPanel).catch(()=>{}); } catch(e) {}
                    const scheduledArchiveAt = new Date(Date.now() + DELIVERY_FOLLOW_UP_DELAY_MS);
                    await Ticket.findOneAndUpdate(
                        { ticketId: interaction.channel.id },
                        {
                            status: 'closed',
                            closeOutcome: 'success',
                            closedAt: new Date(),
                            scheduledArchiveAt,
                            archiveAttempts: 0
                        }
                    );
                    await interaction.channel.send(buildOrderAgainPanel()).catch(error => {
                        logger.error('[Order Again] Failed to send post-delivery order options:', error);
                    });
                    await interaction.channel.send(
                        `✅ **Pesanan berhasil diproses.**\n` +
                        `Terima kasih telah berbelanja di LyraBlox.`
                    );

                    scheduleTicketArchive(interaction.channel, interaction.guild, scheduledArchiveAt, interaction);

                } catch (err) {
                    logger.error('[InteractionCreate] Error delivering Vilog order:', err);
                    return interaction.editReply('❌ Terjadi kesalahan saat memproses pengiriman.');
                }
                return;
            }

            // Standard Product buy actions
            if (customId.startsWith('order_deliver_') || customId.startsWith('order_cancel_')) {
                const isDeliver = customId.startsWith('order_deliver_');
                const orderId = customId.replace(isDeliver ? 'order_deliver_' : 'order_cancel_', '');

                await interaction.deferReply({ ephemeral: true });
                const staffRoleId = await settingsService.get('staff_role_id');
                const adminRoleId = await settingsService.get('admin_role_id');
                const ownerRoleId = await settingsService.get('owner_role_id');

                const member = interaction.member;
                const isAuthorized = member.roles.cache.has(staffRoleId) || 
                                     member.roles.cache.has(adminRoleId) || 
                                     member.roles.cache.has(ownerRoleId) ||
                                     member.permissions.has('Administrator');

                if (!isAuthorized) {
                    return interaction.editReply('❌ Anda tidak memiliki izin untuk memproses pesanan ini.');
                }

                try {
                    const brandingName = await settingsService.get('branding_name', 'LyraBlox');

                    let order;
                    if (isDeliver) {
                        // ATOMIC UPDATE: Mengunci status menjadi success
                        order = await Order.findOneAndUpdate(
                            { orderId, status: { $in: ['pending', 'paid'] } },
                            { $set: { status: 'success' } },
                            { new: true }
                        );
                        
                        if (order) {
                            const pendingOrders = await Order.find({ channelId: interaction.channel.id, status: { $in: ['pending', 'paid'] } });
                            if (pendingOrders.length > 0) {
                                await Order.updateMany(
                                    { channelId: interaction.channel.id, status: { $in: ['pending', 'paid'] } },
                                    { $set: { status: 'success' } }
                                );
                                
                                const allOrders = [order, ...pendingOrders];
                                const totalPrice = allOrders.reduce((sum, o) => sum + o.price, 0);
                                let totalRobux = allOrders.reduce((sum, o) => {
                                    let amt = 0;
                                    if (o.details) {
                                        const pKey = Object.keys(o.details).find(k => k.toLowerCase().includes('amount') || k.toLowerCase().includes('qty') || k.toLowerCase().includes('paket') || k.toLowerCase().includes('robux'));
                                        if (pKey) {
                                            const val = o.details[pKey].toString().replace(/[^0-9]/g, '');
                                            amt = parseInt(val, 10) || 0;
                                        }
                                    }
                                    return sum + amt;
                                }, 0);
                                
                                order.price = totalPrice;
                                if (order.details) {
                                    const pKey = Object.keys(order.details).find(k => k.toLowerCase().includes('amount') || k.toLowerCase().includes('qty') || k.toLowerCase().includes('paket') || k.toLowerCase().includes('robux'));
                                    if (pKey) order.details[pKey] = `${totalRobux} Robux`;
                                }
                            }
                        }
                    } else {
                        // ATOMIC DELETE: Menghapus jika status masih valid
                        order = await Order.findOneAndDelete(
                            { orderId, status: { $in: ['pending', 'paid'] } }
                        );
                    }

                    // Update Voice Status
                    const voiceStatusService = require('../services/voiceStatusService');
                    voiceStatusService.updateAllVoiceStatuses(interaction.client);

                    if (!order) {
                        const existing = await Order.findOne({ orderId });
                        if (!existing) return interaction.editReply('❌ Data pesanan tidak ditemukan di database.');
                        return interaction.editReply(`❌ Pesanan ini sudah berstatus: **${existing.status.toUpperCase()}**.`);
                    }

                    if (isDeliver) {

                        // Send DM to Customer
                        try {
                            const customer = await client.users.fetch(order.userId);
                            if (customer) {
                                const dmMsg = `🎉 **Pesanan Anda telah berhasil diproses!**\n\n` +
                                              `📦 **Order ID:** ${order.orderId}\n` +
                                              `🛍️ **Produk:** ${order.productName}\n` +
                                              `💵 **Total Pembayaran:** Rp ${order.price.toLocaleString('id-ID')}\n\n` +
                                              `Terima kasih telah mempercayai **${brandingName}**.\n` +
                                              `Kami berharap dapat melayani Anda kembali! ✨`;
                                await customer.send(dmMsg);
                            }
                        } catch (e) {
                            logger.warn(`Failed to DM customer ${order.userId}:`, e.message);
                        }

                        // Update ticket message embed
                        const originalMsg = interaction.message;
                        if (originalMsg && originalMsg.embeds.length > 0) {
                            const oldEmbed = originalMsg.embeds[0];
                            const newEmbed = EmbedBuilder.from(oldEmbed)
                                .setColor('#00ff00');
                            
                            if (oldEmbed.description) {
                                const desc = oldEmbed.description;
                                const updatedDesc = desc.replace(/Status:\s*🟡\s*\*Menunggu Pembayaran\*/i, 'Status: **✅ Success**')
                                                       .replace(/Status:\s*🟡\s*Menunggu Pembayaran/i, 'Status: **✅ Success**')
                                                       .replace(/Status:\s*🟢\s*\*Paid\*/i, 'Status: **✅ Success**')
                                                       .replace(/Status:\s*🟢\s*Paid/i, 'Status: **✅ Success**')
                                                       .replace('🟡 Pending', '✅ Success')
                                                       .replace('🟢 Delivered / Completed', '✅ Success');
                                newEmbed.setDescription(updatedDesc);
                            }

                            if (oldEmbed.fields && oldEmbed.fields.length > 0) {
                                const updatedFields = oldEmbed.fields.map(f => {
                                    if (f.name.toLowerCase().includes('status')) {
                                        return { name: f.name, value: '✅ Success', inline: f.inline };
                                    }
                                    return f;
                                });
                                newEmbed.setFields(updatedFields);
                            }
                            
                            const closeBtn = new ActionRowBuilder().addComponents(
                                new ButtonBuilder().setCustomId('ticket_close').setLabel('Close Ticket').setStyle(ButtonStyle.Danger)
                            );

                            await originalMsg.edit({ embeds: [newEmbed], components: [closeBtn] }).catch(() => {});
                        }

                        // Transaction Log — only on Success
                        const logChannelId = await settingsService.get('log_channel_id', '1534624789065498795');
                        const logChannel = logChannelId ? await client.channels.fetch(logChannelId).catch(() => null) : null;
                        if (logChannel) {
                            const customer = await client.users.fetch(order.userId).catch(() => null);
                            const avatarURL = customer ? customer.displayAvatarURL({ dynamic: true, size: 256 }) : client.user.defaultAvatarURL;

                            // Extract robux packet/amount if present
                            let robuxPaket = '-';
                            if (order.details) {
                                const pKey = Object.keys(order.details).find(k => k.toLowerCase().includes('amount') || k.toLowerCase().includes('qty') || k.toLowerCase().includes('paket') || k.toLowerCase().includes('robux'));
                                if (pKey) robuxPaket = order.details[pKey];
                            }

                            // Format time in WIB
                            const now = new Date();
                            const timeStr = now.toLocaleDateString('id-ID', { timeZone: 'Asia/Jakarta', day: '2-digit', month: 'short', year: 'numeric' }) +
                                            '\n' + now.toLocaleTimeString('id-ID', { timeZone: 'Asia/Jakarta', hour: '2-digit', minute: '2-digit', hour12: false }) + ' WIB';

                            const logEmbed = new EmbedBuilder()
                                .setTitle('🧾 Transaction Completed')
                                .setDescription('Pesanan telah berhasil diproses oleh Staff LyraBlox.\n━━━━━━━━━━━━━━━━━━━━━━')
                                .setThumbnail(avatarURL)
                                .addFields(
                                    { name: '👤 Customer', value: `<@${order.userId}>`, inline: true },
                                    { name: '👨‍💼 Staff', value: `<@${interaction.user.id}>`, inline: true },
                                    { name: '\u200b', value: '\u200b', inline: true },
                                    { name: '📦 Produk', value: order.productName, inline: true },
                                    { name: '🎁 Paket', value: `${robuxPaket}`, inline: true },
                                    { name: '\u200b', value: '\u200b', inline: true },
                                    { name: '💰 Total', value: `Rp ${order.price.toLocaleString('id-ID')}`, inline: true },
                                    { name: '📌 Status', value: '✅ Success', inline: true },
                                    { name: '\u200b', value: '\u200b', inline: true },
                                    { name: '🆔 Order ID', value: `\`${order.orderId}\``, inline: true },
                                    { name: '🕒 Waktu', value: timeStr, inline: true },
                                    { name: '\u200b', value: '\u200b', inline: true }
                                )
                                .setFooter({ text: 'LyraBlox • Transaction Log' })
                                .setColor('#2ecc71')
                                .setTimestamp();

                            const sentLogMsg = await logChannel.send({ embeds: [logEmbed] }).catch(() => null);
                            
                            // Update Leaderboard
                            try {
                                const leaderboardService = require('../services/leaderboardService');
                                await leaderboardService.addTransaction(order.userId, order.price, sentLogMsg ? sentLogMsg.id : null, sentLogMsg ? sentLogMsg.createdTimestamp : null);
                                await leaderboardService.updateLeaderboard(client);
                                await leaderboardService.updateCustomerTier(client, order.userId);
                                
                                const { triggerLeaderboardUpdate } = require('../scripts/update_leaderboard');
                                triggerLeaderboardUpdate();
                            } catch (err) {
                                logger.error('[InteractionCreate] Error updating leaderboard:', err);
                            }
                        }

                        await interaction.editReply('✅ Pesanan berhasil diproses.');
                        const reviewPanel = buildReviewPanel(order.orderId);
                        await interaction.channel.send(reviewPanel);
                        try { const c = await client.users.fetch(order.userId); if(c) await c.send(reviewPanel).catch(()=>{}); } catch(e) {}
                        const scheduledArchiveAt = new Date(Date.now() + DELIVERY_FOLLOW_UP_DELAY_MS);
                        await Ticket.findOneAndUpdate(
                            { ticketId: interaction.channel.id },
                            {
                                status: 'closed',
                                closeOutcome: 'success',
                                closedAt: new Date(),
                                scheduledArchiveAt,
                                archiveAttempts: 0
                            }
                        );
                        await interaction.channel.send(buildOrderAgainPanel()).catch(error => {
                            logger.error('[Order Again] Failed to send post-delivery order options:', error);
                        });
                        await interaction.channel.send('✅ **Pesanan telah selesai diproses.**');

                        scheduleTicketArchive(interaction.channel, interaction.guild, scheduledArchiveAt, interaction);
                    } else {
                        // Order telah dihapus secara atomic via findOneAndDelete di atas
                        order.status = 'cancelled';

                        // Send DM to Customer
                        try {
                            const customer = await client.users.fetch(order.userId);
                            if (customer) {
                                const dmMsg = `❌ **Pesanan Anda telah dibatalkan.**\n\n` +
                                              `📦 **Order ID:** ${order.orderId}\n` +
                                              `🛍️ **Produk:** ${order.productName}\n\n` +
                                              `Jika ada pertanyaan, silakan hubungi admin di server **${brandingName}**.`;
                                await customer.send(dmMsg);
                            }
                        } catch (e) {
                            logger.warn(`Failed to DM customer ${order.userId}:`, e.message);
                        }

                        // Update ticket message
                        const originalMsg = interaction.message;
                        if (originalMsg && originalMsg.embeds.length > 0) {
                            const oldEmbed = originalMsg.embeds[0];
                            const newEmbed = EmbedBuilder.from(oldEmbed)
                                .setColor('#ff0000');
                            
                            if (oldEmbed.description) {
                                newEmbed.setDescription(
                                    oldEmbed.description
                                        .replace('🟡 Pending', '🔴 Cancelled')
                                        .replace('🟢 Paid', '🔴 Cancelled')
                                );
                            }

                            if (oldEmbed.fields && oldEmbed.fields.length > 0) {
                                const updatedFields = oldEmbed.fields.map(f => {
                                    if (f.name.toLowerCase().includes('status')) {
                                        return { name: f.name, value: '🔴 Cancelled', inline: f.inline };
                                    }
                                    return f;
                                });
                                newEmbed.setFields(updatedFields);
                            }

                            const closeBtn = new ActionRowBuilder().addComponents(
                                new ButtonBuilder().setCustomId('ticket_close').setLabel('Close Ticket').setStyle(ButtonStyle.Danger)
                            );

                            await originalMsg.edit({ embeds: [newEmbed], components: [closeBtn] }).catch(() => {});
                        }

                        await interaction.editReply('❌ Pesanan telah dibatalkan. Tiket ini akan ditutup otomatis dalam 10 detik.');
                        await Ticket.findOneAndUpdate(
                            { ticketId: interaction.channel.id },
                            { status: 'closed', closeOutcome: 'cancelled' }
                        );

                        setTimeout(() => {
                            archiveTicketChannel(interaction.channel, interaction.guild).catch(err => {
                                reportTicketArchiveFailure(interaction, 'Failed to archive cancelled ticket:', err);
                            });
                        }, 10000);
                    }
                } catch (err) {
                    logger.error('[InteractionCreate] Error processing order action:', err);
                    return interaction.editReply('❌ Terjadi kesalahan saat memproses aksi pesanan.');
                }
            }

            // Ticket Delete / Cancel Order (Staff Only)
            if (customId === 'ticket_delete_order') {
                await interaction.deferReply({ ephemeral: true });
                const ticketOrderService = require('../services/ticketOrderService');
                const isStaff = await ticketOrderService.isStaff(interaction);
                if (!isStaff) {
                    return interaction.editReply('❌ Hanya staf yang dapat menghapus/membatalkan pesanan di tiket ini.');
                }

                const activeOrders = await ticketOrderService.getActiveOrders(interaction.channel.id);
                if (!activeOrders || activeOrders.length === 0) {
                    return interaction.editReply('ℹ️ Tidak ada pesanan aktif (pending/paid) yang dapat dihapus pada tiket ini.');
                }

                const selectMenu = new StringSelectMenuBuilder()
                    .setCustomId('ticket_select_delete_order')
                    .setPlaceholder('Pilih pesanan yang ingin dihapus / dibatalkan...');

                const options = activeOrders.map((ord, idx) => {
                    let robuxOrPkg = '';
                    if (ord.details) {
                        if (ord.details.amount) robuxOrPkg = `${ord.details.amount} Robux`;
                        else if (ord.details.package) robuxOrPkg = ord.details.package;
                        else if (ord.details.packageLabel) robuxOrPkg = ord.details.packageLabel;
                    }
                    let userStr = (ord.details && (ord.details.username || ord.details.robloxUsername)) ? `User: ${ord.details.username || ord.details.robloxUsername}` : '';

                    let desc = `Rp ${(ord.price || 0).toLocaleString('id-ID')}`;
                    if (robuxOrPkg) desc += ` • ${robuxOrPkg}`;
                    if (userStr) desc += ` • ${userStr}`;

                    return {
                        label: `#${idx + 1} - ${ord.orderId} (${ord.productName || 'Order'})`.substring(0, 100),
                        description: desc.substring(0, 100),
                        value: ord.orderId
                    };
                });

                selectMenu.addOptions(options);

                const menuRow = new ActionRowBuilder().addComponents(selectMenu);
                const deleteEmbed = new EmbedBuilder()
                    .setTitle('🗑️ Hapus Pesanan dari Tiket (Staff Only)')
                    .setDescription(
                        `Ditemukan **${activeOrders.length} pesanan aktif** di tiket ini.\n\n` +
                        `Silakan pilih pesanan yang ingin dibatalkan pada menu pilihan di bawah.\n\n` +
                        `⚠️ **Penting:**\n` +
                        `• Menghapus pesanan **TIDAK AKAN** menutup tiket ini.\n` +
                        `• Pesanan yang dihapus akan berstatus \`cancelled\` dan dikeluarkan dari rekap log transaksi.\n` +
                        `• Total pembayaran tiket akan dihitung ulang secara otomatis.`
                    )
                    .setColor('#ef4444');

                return await interaction.editReply({ embeds: [deleteEmbed], components: [menuRow] });
            }

            // Ticket Cancel Delete Order (Cancel Confirmation)
            if (customId === 'ticket_cancel_delete_order') {
                return await interaction.update({ content: '❌ Penghapusan pesanan dibatalkan.', embeds: [], components: [] });
            }

            // Ticket Confirm Delete Order
            if (customId.startsWith('ticket_confirm_delete_')) {
                await interaction.deferUpdate();
                const ticketOrderService = require('../services/ticketOrderService');
                const isStaff = await ticketOrderService.isStaff(interaction);
                if (!isStaff) {
                    return interaction.followUp({ content: '❌ Hanya staf yang dapat menghapus pesanan.', ephemeral: true });
                }

                const orderId = customId.replace('ticket_confirm_delete_', '');
                const cancelledOrder = await ticketOrderService.cancelOrder(orderId, interaction.channel.id);

                if (!cancelledOrder) {
                    return interaction.editReply({ content: '❌ Pesanan tidak ditemukan atau sudah dibatalkan.', embeds: [], components: [] });
                }

                // Update main ticket embed and recalculate totals
                const { remainingOrders, newTotal, newAmount } = await ticketOrderService.updateTicketEmbedAndComponents(interaction.channel, interaction.client);

                // Announce in channel
                let detailDesc = '';
                if (cancelledOrder.details) {
                    if (cancelledOrder.details.amount) detailDesc += `• **Jumlah Robux:** \`${cancelledOrder.details.amount} Robux\`\n`;
                    if (cancelledOrder.details.username || cancelledOrder.details.robloxUsername) {
                        detailDesc += `• **Username Roblox:** \`${cancelledOrder.details.username || cancelledOrder.details.robloxUsername}\`\n`;
                    }
                }

                const noticeEmbed = new EmbedBuilder()
                    .setTitle('🗑️ Pesanan Dibatalkan oleh Staff')
                    .setDescription(
                        `Staff <@${interaction.user.id}> telah membatalkan salah satu pesanan:\n\n` +
                        `• **Order ID:** \`${cancelledOrder.orderId}\`\n` +
                        `• **Produk:** \`${cancelledOrder.productName}\`\n` +
                        detailDesc +
                        `• **Nominal:** \`Rp ${(cancelledOrder.price || 0).toLocaleString('id-ID')}\`\n\n` +
                        `━━━━━━━━━━━━━━━━━━━━━━\n` +
                        `💰 **Total Tagihan Tiket Terbaru:** \`Rp ${newTotal.toLocaleString('id-ID')}\` (${newAmount.toLocaleString('id-ID')} Robux)\n` +
                        `📌 **Sisa Pesanan Aktif:** **${remainingOrders.length} pesanan**\n\n` +
                        `*(Pesan rincian pesanan di bagian atas tiket telah diperbarui otomatis. Tiket tetap aktif.)*`
                    )
                    .setColor('#ef4444')
                    .setTimestamp();

                await interaction.channel.send({ embeds: [noticeEmbed] });

                return await interaction.editReply({
                    content: `✅ Pesanan **${cancelledOrder.orderId}** (Rp ${(cancelledOrder.price || 0).toLocaleString('id-ID')}) berhasil dihapus!\nSisa pesanan aktif: **${remainingOrders.length}**.\nTotal tagihan baru: **Rp ${newTotal.toLocaleString('id-ID')}**.`,
                    embeds: [],
                    components: []
                });
            }

            // Ticket Archive (Staff Only)
            if (customId === 'ticket_archive') {
                await interaction.deferUpdate();
                const staffRoleId = await settingsService.get('staff_role_id');
                const adminRoleId = await settingsService.get('admin_role_id');
                const ownerRoleId = await settingsService.get('owner_role_id');
                const member = interaction.member || await interaction.guild.members.fetch(interaction.user.id);
                const isOwner = interaction.guild.ownerId === interaction.user.id;
                const isAdmin = member.permissions.has('Administrator');
                const isStaff = member.roles.cache.has(staffRoleId) ||
                                member.roles.cache.has(adminRoleId) ||
                                member.roles.cache.has(ownerRoleId) ||
                                isOwner || isAdmin;

                if (!isStaff) {
                    return interaction.followUp({
                        content: '❌ Hanya staf yang dapat mengarsipkan ticket ini.',
                        ephemeral: true
                    });
                }

                try {
                    await archiveTicketChannel(interaction.channel, interaction.guild);
                    await interaction.editReply({ components: [] }).catch(() => {});
                } catch (err) {
                    logger.error('[Ticket Archive] Failed to archive reopened ticket:', err);
                    await interaction.followUp({
                        content: '❌ Gagal mengarsipkan ticket.',
                        ephemeral: true
                    }).catch(() => {});
                }
                return;
            }

            // Ticket Reopen (Staff Only)
            if (customId === 'ticket_reopen' || customId.startsWith('ticket_reopen_')) {
                await interaction.deferUpdate();
                const staffRoleId = await settingsService.get('staff_role_id');
                const adminRoleId = await settingsService.get('admin_role_id');
                const ownerRoleId = await settingsService.get('owner_role_id');
                const member = interaction.member || await interaction.guild.members.fetch(interaction.user.id);
                const isOwner = interaction.guild.ownerId === interaction.user.id;
                const isAdmin = member.permissions.has('Administrator');
                const isStaff = member.roles.cache.has(staffRoleId) ||
                                member.roles.cache.has(adminRoleId) ||
                                member.roles.cache.has(ownerRoleId) ||
                                isOwner || isAdmin;

                if (!isStaff) {
                    return interaction.followUp({
                        content: '❌ Hanya staf yang dapat membuka kembali ticket ini.',
                        ephemeral: true
                    });
                }

                try {
                    let reopenedChannel;
                    if (customId === 'ticket_reopen') {
                        reopenedChannel = await reopenTicketChannel(interaction.channel, interaction.guild);
                    } else {
                        const ticketId = customId.slice('ticket_reopen_'.length);
                        const archivedTicket = await Ticket.findOne({ ticketId });
                        if (!archivedTicket) throw new Error(`Data ticket ${ticketId} tidak ditemukan.`);

                        let archivedChannel;
                        try {
                            archivedChannel = await interaction.guild.channels.fetch(ticketId);
                        } catch (fetchError) {
                            if (fetchError.code !== 10003) throw fetchError;
                            archivedChannel = null;
                        }
                        if (archivedChannel) {
                            reopenedChannel = await reopenTicketChannel(archivedChannel, interaction.guild);
                        } else {
                            reopenedChannel = await reopenTicketFromLog(archivedTicket, interaction.guild);
                        }
                    }
                    const reopenEmbed = interaction.message.embeds[0]
                        ? EmbedBuilder.from(interaction.message.embeds[0])
                            .setTitle('🔓 Ticket Dibuka Kembali')
                            .setDescription(`Ticket baru: <#${reopenedChannel.id}>. Transcript sebelumnya tetap terlampir di log staff.`)
                        : null;
                    if (reopenEmbed) {
                        reopenEmbed.setFields(interaction.message.embeds[0].fields.map(field =>
                            field.name.toLowerCase().includes('status')
                                ? { ...field, value: '🔓 Dibuka kembali' }
                                : field
                        ));
                    }
                    await interaction.editReply({
                        ...(reopenEmbed ? { embeds: [reopenEmbed] } : {}),
                        components: []
                    }).catch(() => {});
                } catch (err) {
                    logger.error('[Ticket Reopen] Failed to reopen ticket:', err);
                    await interaction.followUp({
                        content: '❌ Gagal membuka kembali ticket.',
                        ephemeral: true
                    }).catch(() => {});
                }
                return;
            }

            // Ticket Close Confirmation
            if (customId === 'ticket_close') {
                await interaction.deferReply({ ephemeral: true });
                const staffRoleId = await settingsService.get('staff_role_id');
                const adminRoleId = await settingsService.get('admin_role_id');
                const ownerRoleId = await settingsService.get('owner_role_id');

                const member = await interaction.guild.members.fetch(interaction.user.id);
                const isOwner = interaction.guild.ownerId === interaction.user.id;
                const isAdmin = member.permissions.has('Administrator');
                const isStaff = member.roles.cache.has(staffRoleId) ||
                                member.roles.cache.has(adminRoleId) ||
                                member.roles.cache.has(ownerRoleId) ||
                                isOwner || isAdmin;

                if (!isStaff) {
                    return interaction.editReply('❌ Hanya staf yang dapat menutup tiket ini.');
                }

                const confirmEmbed = new EmbedBuilder()
                    .setTitle('⚠️ Konfirmasi Penutupan Ticket')
                    .setDescription('Apakah Anda yakin ingin menutup Ticket ini?')
                    .setColor('#ffaa00');

                const row = new ActionRowBuilder().addComponents(
                    new ButtonBuilder()
                        .setCustomId('ticket_close_confirm')
                        .setLabel('Ya')
                        .setEmoji('✅')
                        .setStyle(ButtonStyle.Success),
                    new ButtonBuilder()
                        .setCustomId('ticket_close_cancel')
                        .setLabel('Batal')
                        .setEmoji('❌')
                        .setStyle(ButtonStyle.Danger)
                );

                return await interaction.editReply({ embeds: [confirmEmbed], components: [row] });
            }

            // Ticket Close Cancel
            if (customId === 'ticket_close_cancel') {
                await interaction.deferUpdate();
                const staffRoleId = await settingsService.get('staff_role_id');
                const adminRoleId = await settingsService.get('admin_role_id');
                const ownerRoleId = await settingsService.get('owner_role_id');

                const member = interaction.member || await interaction.guild.members.fetch(interaction.user.id);
                const isOwner = interaction.guild.ownerId === interaction.user.id;
                const isAdmin = member.permissions.has('Administrator');
                const isStaff = member.roles.cache.has(staffRoleId) ||
                                member.roles.cache.has(adminRoleId) ||
                                member.roles.cache.has(ownerRoleId) ||
                                isOwner || isAdmin;

                if (!isStaff) {
                    return interaction.followUp({ content: '❌ Hanya staf yang dapat membatalkan penutupan tiket ini.', ephemeral: true });
                }

                return await interaction.editReply({ content: '❌ Penutupan tiket dibatalkan.', embeds: [], components: [] });
            }

            // Ticket Close Confirm Exec
            if (customId === 'ticket_close_confirm') {
                await interaction.deferUpdate();
                const staffRoleId = await settingsService.get('staff_role_id');
                const adminRoleId = await settingsService.get('admin_role_id');
                const ownerRoleId = await settingsService.get('owner_role_id');

                const member = interaction.member || await interaction.guild.members.fetch(interaction.user.id);
                const isOwner = interaction.guild.ownerId === interaction.user.id;
                const isAdmin = member.permissions.has('Administrator');
                const isStaff = member.roles.cache.has(staffRoleId) ||
                                member.roles.cache.has(adminRoleId) ||
                                member.roles.cache.has(ownerRoleId) ||
                                isOwner || isAdmin;

                if (!isStaff) {
                    return interaction.followUp({ content: '❌ Hanya staf yang dapat menutup tiket ini.', ephemeral: true });
                }

                const channelId = interaction.channel.id;
                if (activeClosures.has(channelId)) {
                    return interaction.reply({ content: '⚠️ Proses penutupan tiket sedang berjalan.', ephemeral: true });
                }
                activeClosures.add(channelId);

                await Ticket.findOneAndUpdate(
                    { ticketId: channelId },
                    { status: 'closed', closeOutcome: 'cancelled' }
                );

                let secondsLeft = 10;
                const countdownEmbed = new EmbedBuilder()
                    .setDescription(`🔒 Ticket akan masuk arsip otomatis dalam:\n**${secondsLeft} Detik**`)
                    .setColor('#ff0000');

                await interaction.editReply({ embeds: [countdownEmbed], components: [] });

                const interval = setInterval(async () => {
                    secondsLeft -= 1;
                    if (secondsLeft <= 0) {
                        clearInterval(interval);
                        activeClosures.delete(channelId);
                        
                        const channel = interaction.guild.channels.cache.get(channelId);
                        if (channel) {
                            await archiveTicketChannel(channel, interaction.guild).catch(err => {
                                reportTicketArchiveFailure(interaction, 'Failed to archive closed ticket:', err);
                            });
                        }
                    } else {
                        const updateEmbed = new EmbedBuilder()
                            .setDescription(`🔒 Ticket akan masuk arsip otomatis dalam:\n**${secondsLeft} Detik**`)
                            .setColor('#ff0000');
                        await interaction.editReply({ embeds: [updateEmbed] }).catch(() => {
                            clearInterval(interval);
                            activeClosures.delete(channelId);
                        });
                    }
                }, 1000);
                return;
            }

            // Update Payout Status Eligibility Check
            if (customId.startsWith('check_eligibility_')) {
                await interaction.deferReply({ ephemeral: true });
                const targetDiscordId = customId.replace('check_eligibility_', '');

                const dbUser = await User.findOne({ discordId: targetDiscordId });
                if (!dbUser) {
                    return interaction.editReply('❌ Data user tidak ditemukan di database.');
                }

                const groupId = await settingsService.get('roblox_group_id', process.env.GROUP_ID);
                if (groupId && dbUser.robloxId) {
                    try {
                        const rank = await noblox.getRankInGroup(parseInt(groupId), dbUser.robloxId).catch(() => 0);
                        if (rank === 0) {
                            return interaction.editReply(`⚠️ Akun Roblox **@${dbUser.robloxUsername}** belum bergabung ke grup Roblox kami. Silakan masuk ke grup terlebih dahulu untuk bisa menerima payout!`);
                        }
                    } catch (err) {
                        console.error('Failed to check group rank:', err);
                    }
                }

                const joinedAt = dbUser.createdAt || new Date();
                const diffTime = Math.abs(new Date() - joinedAt);
                const diffDays = Math.floor(diffTime / (1000 * 60 * 60 * 24));

                const roleId = await settingsService.get('eligible_role_id', process.env.ELIGIBLE_ROLE_ID);
                const member = await interaction.guild.members.fetch(targetDiscordId).catch(() => null);

                if (diffDays >= 14 || dbUser.eligibleForPayout) {
                    dbUser.eligibleForPayout = true;
                    await dbUser.save();

                    if (roleId && member) {
                        try {
                            if (!member.roles.cache.has(roleId)) {
                                await member.roles.add(roleId);
                            }
                        } catch (err) {
                            console.error('Failed to add eligible role:', err);
                        }
                    }

                    const oldEmbed = interaction.message.embeds[0];
                    if (oldEmbed) {
                        const embed = EmbedBuilder.from(oldEmbed);
                        const fields = oldEmbed.fields.map(f => {
                            if (f.name.includes('Eligible Date')) {
                                return { name: '✅ Status Eligibility', value: '🎉 **ELIGIBLE (Sudah +14 Hari)**', inline: true };
                            }
                            return f;
                        });
                        embed.setFields(fields);
                        embed.setColor('#00ff00');

                        const row = new ActionRowBuilder().addComponents(
                            new ButtonBuilder()
                                .setCustomId(`check_eligibility_${targetDiscordId}`)
                                .setLabel('✅ Eligible')
                                .setStyle(ButtonStyle.Success)
                                .setDisabled(true)
                        );

                        await interaction.message.edit({ embeds: [embed], components: [row] }).catch(() => {});
                    }

                    return interaction.editReply('🎉 Sukses! Akun telah terverifikasi sebagai **Eligible** dan role telah diberikan.');
                } else {
                    return interaction.editReply(`⏳ Akun belum memenuhi syarat durasi server (butuh 14 hari).\n\n• Roblox: **@${dbUser.robloxUsername}**\n• Durasi bergabung: **${diffDays} hari**\n• Sisa waktu: **${14 - diffDays} hari** lagi.`);
                }
            }

            // Tutorial V2L
            if (customId === 'tutorial_v2l') {
                return interaction.reply({
                    content: `# 🔐・Aktifkan Verifikasi 2 Langkah (V2L)\n\n> **V2L wajib diaktifkan untuk membantu menaikkan limit penerima Robux.** 📈\n\n## 📖 Cara Mengaktifkan\n\n① **Buka Menu**\nTekan ikon ☰ **(garis tiga)** di pojok kiri atas Roblox.\n② **Masuk ke Pengaturan**\nScroll ke bawah, lalu pilih **⚙️ Settings.**\n③ **Pilih Informasi Akun**\nMasuk ke menu **Account Info.**\n④ **Buka Keamanan**\nTekan **Account Info** di bagian atas, lalu ubah ke menu **Security.**\n⑤ **Aktifkan V2L**\nScroll ke bagian **Verifikasi 2 Langkah**, lalu pilih salah satu metode berikut:\n\n### 📧 Verifikasi Email (Disarankan)\n- Pilih **Email (Secure)**.\n- Masukkan kode verifikasi yang dikirim ke email akunmu.\n- Selesai ✅\n\n### 📱 Aplikasi Authenticator (Paling Aman)\n- Pilih **Authenticator App (Very Secure)**.\n- Scan QR Code menggunakan:\n> • Google Authenticator  \n> • Microsoft Authenticator  \n> • Authy\n- Masukkan kode 6 digit yang muncul.\n- Selesai ✅\n\n## ⚠️ Perhatian\n- Pastikan email akun sudah **Verified**.\n- Jangan pernah membagikan kode verifikasi maupun Recovery Code kepada siapa pun.\n- Setelah V2L aktif, beri tahu admin agar pesanan bisa segera diproses.\n\n🎥 **Video Tutorial:** https://youtu.be/R9yrdvo6Zs8?si=KuY7I_L0ZrZN5LlD`,
                    ephemeral: true
                });
            }

            // Tutorial Cek Limit
            if (customId === 'tutorial_cek_limit') {
                return interaction.reply({
                    content: `# 📊・Cara Cek Riwayat Penerimaan Robux\n\n> Digunakan untuk mengecek apakah akunmu **masih bisa menerima Robux** atau **sudah mencapai batas transfer bulanan**.\n\n## 📖 Cara Mengecek\n\n**1.** Buka Roblox, lalu tekan **☰** (garis tiga) di pojok kiri atas.\n\n**2.** Scroll ke bawah, lalu pilih **⚙️ Settings**.\n\n**3.** Masuk ke menu **Account Info**.\n\n**4.** Tekan **Account Info** di bagian atas, lalu pilih **Robux**.\n\n**5.** Pastikan **Transfer Limits** menunjukkan:\n> 📅 Daily Limit : **5.000 Robux**  \n> 📅 Monthly Limit : **10.000 Robux**\n\n**6.** Tekan **Transaction History**.\n\n**7.** Lihat bagian **Robux Transfers Received**.\n\n### ✅ Jika angkanya masih di bawah **10.000 Robux**\n> Akun **masih bisa menerima Robux**.\n\n### ❌ Jika total sudah **10.000 Robux atau lebih**\n> Akun **sudah mencapai batas transfer bulanan** dan **belum bisa menerima Robux lagi** sampai limit di-reset oleh Roblox.\n\n## ⚠️ Penting\n- Limit **10.000 Robux/bulan** berlaku untuk akun yang sudah mengaktifkan **Verifikasi 2 Langkah (2SV)**.\n- Sebelum memesan, pastikan limit akunmu masih tersedia agar proses transaksi tidak gagal.`,
                    ephemeral: true
                });
            }

            // Order Confirmation (Confirm & Cancel)
            if (customId.startsWith('cancel_order_')) {
                const sessionId = customId.replace('cancel_order_', '');
                orderSessions.delete(sessionId);
                return interaction.reply({
                    content: '❌ Sesi dibatalkan. Data tidak disimpan. Silakan tekan tombol Order di channel kembali jika ingin mengulang.',
                    ephemeral: true
                });
            }

            if (customId.startsWith('confirm_order_')) {
                const sessionId = customId.replace('confirm_order_', '');
                const session = orderSessions.get(sessionId);

                if (!session) {
                    return interaction.reply({
                        content: '❌ Sesi konfirmasi telah kedaluwarsa atau tidak valid. Silakan order ulang.',
                        ephemeral: true
                    });
                }

                await interaction.deferReply({ ephemeral: true });

                try {
                    // Sequential Order ID
                    const totalOrders = await Order.countDocuments();
                    const orderId = `LB-${String(totalOrders + 1).padStart(6, '0')}`;

                    // Determine Category
                    const categoryKey = session.type === 'gig' ? 'gig_category_id' : (session.type === 'visend' ? 'visend_category_id' : 'vilog_category_id');
                    let categoryId = await settingsService.get(categoryKey);
                    if (!categoryId) {
                        categoryId = await settingsService.get('global_ticket_category_id');
                    }
                    const categoryChannel = categoryId ? await interaction.guild.channels.fetch(categoryId).catch(() => null) : null;

                    // Permissions
                    const staffRoleId = await settingsService.get('staff_role_id');
                    const adminRoleId = await settingsService.get('admin_role_id');
                    const ownerRoleId = await settingsService.get('owner_role_id');

                    const permissions = [
                        { id: interaction.guild.id, deny: ['ViewChannel'] },
                        { id: interaction.user.id, allow: ['ViewChannel', 'SendMessages', 'ReadMessageHistory'] },
                        { id: client.user.id, allow: ['ViewChannel', 'SendMessages', 'ReadMessageHistory', 'ManageChannels'] }
                    ];

                    if (staffRoleId) permissions.push({ id: staffRoleId, allow: ['ViewChannel', 'SendMessages', 'ReadMessageHistory'] });
                    if (adminRoleId && adminRoleId !== staffRoleId) permissions.push({ id: adminRoleId, allow: ['ViewChannel', 'SendMessages', 'ReadMessageHistory'] });
                    if (ownerRoleId && ownerRoleId !== staffRoleId && ownerRoleId !== adminRoleId) permissions.push({ id: ownerRoleId, allow: ['ViewChannel', 'SendMessages', 'ReadMessageHistory'] });

                    const isGIG = session.type === 'gig';
                    const isVisend = session.type === 'visend';
                    
                    const productName = isGIG ? 'Gift In Game' : (isVisend ? 'Robux Via Send' : 'Robux Via Login');
                    const amountDisplay = isGIG ? session.amount : session.amount;

                    // Create Ticket Channel
                    const channelPrefix = isGIG ? 'gig' : (isVisend ? 'visend' : 'vilog');
                    const channelName = `${channelPrefix}-${amountDisplay}r-${interaction.user.username}`;
                    const channel = await interaction.guild.channels.create({
                        name: channelName,
                        type: 0, // GuildText
                        parent: categoryChannel ? categoryChannel.id : null,
                        permissionOverwrites: permissions
                    });

                    // Create DB Records
                    await Order.create({
                        orderId,
                        userId: interaction.user.id,
                        productName,
                        price: session.price,
                        subtotal: session.price,
                        rounding: 0,
                        status: 'pending',
                        channelId: channel.id,
                        details: isGIG ? {
                            gameLink: session.gameLink,
                            gamepassName: session.gamepassName,
                            amount: session.amount,
                            price: session.price,
                            rate: session.rate
                        } : {
                            username: session.robloxUsername,
                            ...(session.type.startsWith('boost_') ? {} : { password: session.robloxPassword }),
                            amount: session.amount,
                            price: session.price,
                            package: session.isCustom ? 'Custom' : undefined
                        }
                    });

                    await Ticket.create({
                        ticketId: channel.id,
                        ownerId: interaction.user.id,
                        productName,
                        orderId,
                        status: 'open'
                    });

                    // Update Voice Status
                    const voiceStatusService = require('../services/voiceStatusService');
                    voiceStatusService.updateAllVoiceStatuses(interaction.client);
                    const qrAttachment = await createQrAttachment();

                    let ticketEmbed;
                    if (isGIG) {
                        ticketEmbed = new EmbedBuilder()
                            .setTitle('🛒 Pesanan LyraBlox')
                            .setDescription(
                                `Halo <@${interaction.user.id}>,\n\n` +
                                `Terima kasih telah menggunakan layanan Gift In Game LyraBlox.\n` +
                                `Pesanan Anda berhasil dibuat.\n\n━━━━━━━━━━━━━━━━━━━━━━\n\n` +
                                `📦 **Detail Pesanan**`
                            )
                            .setColor('#f43f5e')
                            .addFields(
                                { name: '📦 Produk', value: 'Gift In Game', inline: true },
                                { name: '🎮 Game / Map', value: `\`${session.gameLink || '-'}\``, inline: true },
                                { name: '🎁 Gamepass', value: `\`${session.gamepassName || '-'}\``, inline: true },
                                { name: '💎 Harga Gamepass', value: `\`${session.amount.toLocaleString('id-ID')} Robux\``, inline: true },
                                { name: '💰 Total Pembayaran', value: `\`Rp ${session.price.toLocaleString('id-ID')}\``, inline: true },
                                { name: '👤 Username', value: `\`${session.robloxUsername || '-'}\``, inline: true },
                                { name: '📌 Status', value: '🟡 Pending', inline: true },
                                { name: '━━━━━━━━━━━━━━━━━━━━━━', value: '\u200b', inline: false },
                                { name: '💳 Pembayaran', value: `Silakan lakukan pembayaran sesuai dengan total yang tertera di atas.\n\n🟦 **GoPay**\n\`081393625527\``, inline: false },
                                { name: '━━━━━━━━━━━━━━━━━━━━━━', value: '\u200b', inline: false },
                                { name: PAYMENT_NOTICE_TITLE, value: PAYMENT_NOTICE, inline: false }
                            )

                            .setTimestamp();
                    } else {
                        ticketEmbed = new EmbedBuilder()
                            .setTitle('🛒 Pesanan LyraBlox')
                            .setDescription(`Halo <@${interaction.user.id}>, pesananmu sudah masuk. Silakan lanjutkan pembayaran sesuai instruksi di bawah.`)
                            .addFields(
                                { name: '📦 Produk', value: productName, inline: true },
                                { name: '🎁 Paket', value: `\`${session.isCustom ? 'Custom' : (session.packageLabel || session.amount.toLocaleString('id-ID') + ' Robux')}\``, inline: true },
                                ...(session.isCustom ? [{ name: '💎 Jumlah Robux', value: `\`${session.amount.toLocaleString('id-ID')} Robux\``, inline: true }] : []),
                                { name: '💰 Total', value: `\`Rp ${session.price.toLocaleString('id-ID')}\``, inline: true },
                                { name: '👤 Username', value: `\`${session.robloxUsername}\``, inline: true },
                                ...((isVisend || session.type.startsWith('boost_')) ? [] : [{ name: '🔑 Password', value: `||${session.robloxPassword}||`, inline: true }]),
                                { name: '📌 Status', value: '🟡 Pending', inline: true },
                                { name: '━━━━━━━━━━━━━━━━━━━━━━', value: '\u200b', inline: false },
                                { name: '💳 Pembayaran', value: `Silakan lakukan pembayaran sesuai dengan total yang tertera di atas.\n\n🟦 **GoPay**\n\`081393625527\``, inline: false },
                                { name: '━━━━━━━━━━━━━━━━━━━━━━', value: '\u200b', inline: false },
                                { name: PAYMENT_NOTICE_TITLE, value: PAYMENT_NOTICE, inline: false }
                            )

                            .setColor('#ffaa00')
                            .setTimestamp();
                    }

                    if (session.robloxUsername) {
                        const avatarUrl = session.avatarUrl || await resolveRobloxAvatarUrl(session.robloxUsername, session.robloxId);
                        ticketEmbed.setThumbnail(avatarUrl || 'https://tr.rbxcdn.com/default-headshot');
                    }

                    const row = new ActionRowBuilder().addComponents(
                        new ButtonBuilder().setCustomId(`robux_deliver_${orderId}`).setLabel('Mark Delivered').setStyle(ButtonStyle.Success),
                        new ButtonBuilder().setCustomId('ticket_close').setLabel('Close Ticket').setStyle(ButtonStyle.Danger)
                    );
                    
                    const row2 = new ActionRowBuilder().addComponents(
                        new ButtonBuilder().setCustomId('ticket_delete_order').setLabel('🗑️ Hapus Pesanan').setStyle(ButtonStyle.Secondary)
                    );

                    if (isGIG) {
                        row2.addComponents(
                            new ButtonBuilder().setCustomId('gig_region_change').setLabel('🔄 Ajukan Ganti Region').setStyle(ButtonStyle.Secondary)
                        );
                    }

                    if (isVisend) {
                        row2.addComponents(
                            new ButtonBuilder().setCustomId('tutorial_v2l').setLabel('🔐 Tutorial V2L').setStyle(ButtonStyle.Secondary),
                            new ButtonBuilder().setCustomId('tutorial_cek_limit').setLabel('📊 Cek Limit Robux').setStyle(ButtonStyle.Secondary)
                        );
                    }

                    const staffMention = staffRoleId ? `<@&${staffRoleId}>` : '';
                    const adminMention = adminRoleId ? `<@&${adminRoleId}>` : '';
                    await channel.send(`${interaction.user} | ${staffMention} ${adminMention}`);
                    await channel.send({ 
                        embeds: [ticketEmbed], 
                        components: [row, row2]
                    });
                    await channel.send({
                        content: '📷 **QR Code Pembayaran:**',
                        files: [qrAttachment]
                    });

                    // Hapus sesi setelah sukses
                    orderSessions.delete(sessionId);

                    await interaction.editReply(`✅ Pesanan dikonfirmasi! Silakan lanjutkan pembayaran di tiket: ${channel}`);
                } catch (err) {
                    logger.error('[InteractionCreate] Error confirming order:', err);
                    return interaction.editReply('❌ Terjadi kesalahan saat memproses pesanan.');
                }
            }
        }
        
        // Helper function for Bulk Order
        const handleBulkOrder = async (i, session, activeTicket) => {
            const bulkRow = new ActionRowBuilder().addComponents(
                new ButtonBuilder().setCustomId(`bulk_append`).setLabel('Tambah ke Tiket Aktif').setStyle(ButtonStyle.Primary)
            );
            const bulkEmbed = new EmbedBuilder()
                .setTitle('⚠️ Tiket Aktif Ditemukan')
                .setDescription(`Anda masih memiliki tiket yang belum selesai di <#${activeTicket.ticketId}>.\nSilakan tekan tombol di bawah ini untuk menambahkan pesanan baru ke tiket tersebut.`)
                .setColor('#ffaa00');
            
            const bulkReply = await i.editReply({ embeds: [bulkEmbed], components: [bulkRow] });
            const bulkCollector = bulkReply.createMessageComponentCollector({
                filter: btn => btn.user.id === i.user.id,
                time: 60000
            });
            bulkCollector.on('collect', async btn => {
                await btn.deferUpdate();
                if (btn.customId === 'bulk_append') {
                    bulkCollector.stop();
                    const newOrderId = `LB-${Math.random().toString(36).substring(2, 8).toUpperCase()}`;
                    await Order.create({
                        orderId: newOrderId,
                        userId: btn.user.id,
                        productName: session.type === 'gig' ? 'Gift In Game' : (session.type === 'visend' ? 'Robux Via Send' : 'Robux Via Login'),
                        price: session.price,
                        subtotal: session.price,
                        rounding: 0,
                        status: 'pending',
                        channelId: activeTicket.ticketId,
                        snapshot: { price: session.price, amount: session.amount, rate: session.rate },
                        details: session.type === 'gig' ? {
                            gameLink: session.gameLink,
                            gamepassName: session.gamepassName,
                            amount: session.amount,
                            price: session.price,
                            rate: session.rate
                        } : {
                            username: session.robloxUsername,
                            password: session.robloxPassword,
                            amount: session.amount,
                            price: session.price,
                            package: session.isCustom ? 'Custom' : undefined
                        }
                    });

                    // Update Voice Status
                    const voiceStatusService = require('../services/voiceStatusService');
                    voiceStatusService.updateAllVoiceStatuses(interaction.client);
                    
                    const channel = client.channels.cache.get(activeTicket.ticketId);
                    if (channel) {
                        let warningText = '';
                        try {
                            const messages = await channel.messages.fetch({ limit: 50 });
                            const botMsg = messages.find(m => m.author.id === client.user.id && m.embeds.length > 0 && m.components.length > 0);
                            
                            if (botMsg) {
                                const oldEmbed = botMsg.embeds[0];
                                const usernameField = oldEmbed.fields.find(f => f.name.toLowerCase().includes('username'));
                                if (usernameField) {
                                    let oldUsername = usernameField.value.replace(/`/g, '').trim();
                                    oldUsername = oldUsername.replace(/^text\s*/i, '').trim(); // Remove literal 'text' if Discord injects it
                                    if (oldUsername.toLowerCase() !== session.robloxUsername.toLowerCase()) {
                                        warningText = `\n\n⚠️ **PERINGATAN USERNAME BERBEDA:**\n- Username pesanan utama: \`${oldUsername}\`\n- Username pesanan baru: \`${session.robloxUsername}\`\n\nMohon konfirmasi jika pesanan ini memang untuk akun yang berbeda.`;
                                    }
                                }

                                const { EmbedBuilder } = require('discord.js');
                                const newEmbed = EmbedBuilder.from(oldEmbed);
                                
                                // Calculate new total from all pending orders
                                const pendingOrders = await Order.find({ channelId: activeTicket.ticketId, status: 'pending' });
                                const newTotal = pendingOrders.reduce((sum, o) => sum + o.price, 0);
                                const newAmount = pendingOrders.reduce((sum, o) => {
                                    let amt = 0;
                                    if (o.details && o.details.amount) amt = parseInt(o.details.amount) || 0;
                                    return sum + amt;
                                }, 0);
                                
                                if (oldEmbed.fields && oldEmbed.fields.length > 0) {
                                    const updatedFields = [...oldEmbed.fields];
                                    
                                    for (let i = 0; i < updatedFields.length; i++) {
                                        const fname = updatedFields[i].name.toLowerCase();
                                        if (fname.includes('paket') || fname.includes('jumlah robux') || fname.includes('harga gamepass') || fname.includes('jumlah')) {
                                            if (updatedFields[i].value.includes('Custom')) {
                                                // Keep it as custom or update if needed
                                            } else {
                                                updatedFields[i].value = `\`${newAmount.toLocaleString('id-ID')} Robux\``;
                                            }
                                        }
                                        if (fname.includes('total')) {
                                            updatedFields[i].value = `\`Rp ${newTotal.toLocaleString('id-ID')}\``;
                                        }
                                    }

                                    // Identify where the "Total Pembayaran" or "Total" field is
                                    const totalFieldIndex = updatedFields.findIndex(f => f.name.toLowerCase().includes('total'));
                                    
                                    // Construct the new order field
                                    const productName = session.type === 'gig' ? 'Gift In Game' : (session.type === 'visend' ? 'Robux Via Send' : 'Robux Via Login');
                                    let packageLabel = session.isCustom ? 'Custom' : `${session.amount} Robux`;
                                    const orderCount = pendingOrders.length;
                                    const newOrderField = {
                                        name: `📦 Tambahan ke-${orderCount}: ${productName}`,
                                        value: `**Username:** \`${session.robloxUsername || '-'}\`\n**Paket:** \`${packageLabel}\`\n**Harga:** \`Rp ${session.price.toLocaleString('id-ID')}\``,
                                        inline: false
                                    };
                                    
                                    if (totalFieldIndex !== -1) {
                                        // Insert the new order before the total field
                                        updatedFields.splice(totalFieldIndex, 0, newOrderField);
                                    } else {
                                        updatedFields.push(newOrderField);
                                    }
                                    
                                    newEmbed.setFields(updatedFields);
                                }
                                let updatedComponents = botMsg.components.map(r => ActionRowBuilder.from(r));
                                const hasDeleteBtn = updatedComponents.some(r => r.components.some(c => c.data.custom_id === 'ticket_delete_order'));
                                if (!hasDeleteBtn) {
                                    let added = false;
                                    for (const r of updatedComponents) {
                                        if (r.components.length < 5) {
                                            r.addComponents(new ButtonBuilder().setCustomId('ticket_delete_order').setLabel('🗑️ Hapus Pesanan').setStyle(ButtonStyle.Secondary));
                                            added = true;
                                            break;
                                        }
                                    }
                                    if (!added && updatedComponents.length < 5) {
                                        updatedComponents.push(new ActionRowBuilder().addComponents(
                                            new ButtonBuilder().setCustomId('ticket_delete_order').setLabel('🗑️ Hapus Pesanan').setStyle(ButtonStyle.Secondary)
                                        ));
                                    }
                                }
                                await botMsg.edit({ embeds: [newEmbed], components: updatedComponents });
                            }
                        } catch (e) {
                            console.error('[BulkOrder] Error updating original embed', e);
                        }

                        const qrAttachment = await createQrAttachment();
                        
                        const gigDetails = session.type === 'gig' ? `**Game / Map:** \`${session.gameLink || '-'}\`\n**Gamepass:** \`${session.gamepassName || '-'}\`\n` : '';
                        const bulkNotifyEmbed = new EmbedBuilder()
                            .setTitle('🛒 Pesanan Tambahan Diterima')
                            .setDescription(
                                `Halo <@${btn.user.id}>, pesanan baru telah ditambahkan ke tiket ini!\n\n` +
                                `**Produk:** \`${session.type === 'gig' ? 'Gift In Game' : (session.type === 'visend' ? 'Robux Via Send' : 'Robux Via Login')}\`\n` +
                                gigDetails +
                                `**Tambahan Robux:** \`${session.amount.toLocaleString('id-ID')} Robux\`\n` +
                                `**Tambahan Biaya:** \`Rp ${session.price.toLocaleString('id-ID')}\`\n\n` +
                                `*(Total tagihan pada pesan utama tiket ini telah diperbarui secara otomatis.)*\n\n` +
                                `**📝 Info Pembayaran:**\n` +
                                `Jika Anda **sudah** membayar orderan sebelumnya, Anda hanya perlu mentransfer nominal **Tambahan Biaya** di atas.\n` +
                                `Namun, jika **belum**, silakan ikuti **Total Pembayaran terbaru** yang ada di informasi pesan utama di atas.` +
                                warningText
                            )
                            .addFields(
                                { name: '━━━━━━━━━━━━━━━━━━━━━━', value: '\u200b', inline: false },
                                {
                                    name: '💳 Metode Pembayaran',
                                    value: BULK_PAYMENT_METHODS,
                                    inline: false
                                },
                                { name: PAYMENT_NOTICE_TITLE, value: PAYMENT_NOTICE, inline: false }
                            )

                            .setColor(warningText ? '#ffcc00' : '#00ff00')
                            .setTimestamp();
                            
                        await channel.send({ 
                            embeds: [bulkNotifyEmbed]
                        });
                        await channel.send({
                            content: '📷 **QR Code Pembayaran:**',
                            files: [qrAttachment]
                        });
                        
                        // Send plain text format for easy copying on Android
                        const plainTextFormat = `**Format Order Tambahan (Copas):**\n\`\`\`\nUsername: ${session.robloxUsername || '-'}\nPaket: ${session.amount} Robux\nHarga: Rp ${session.price.toLocaleString('id-ID')}\n\`\`\``;
                        await channel.send({ content: plainTextFormat });
                    }
                    return btn.editReply({ content: `✅ Pesanan berhasil ditambahkan ke <#${activeTicket.ticketId}>. Silakan lanjutkan pembayaran di sana.`, embeds: [], components: [] });
                }
            });
        };

        // Handle Modal Submissions
        if (interaction.isModalSubmit()) {
            const { customId } = interaction;

            if (customId === 'modal_mm_fee_create' || customId.startsWith('modal_mm_fee_edit_')) {
                await interaction.deferReply({ ephemeral: true });
                const configService = require('../services/configService');

                const minAmount = parseInt(interaction.fields.getTextInputValue('minAmount').replace(/\D/g, '')) || 0;
                const maxAmount = parseInt(interaction.fields.getTextInputValue('maxAmount').replace(/\D/g, '')) || 999999999;
                const fee = parseInt(interaction.fields.getTextInputValue('feeAmount').replace(/\D/g, '')) || 0;
                const displayOrder = parseInt(interaction.fields.getTextInputValue('displayOrder').replace(/\D/g, '')) || 0;

                const data = { minAmount, maxAmount, fee, displayOrder, isActive: true };

                try {
                    if (customId === 'modal_mm_fee_create') {
                        await configService.createMMFee(data, interaction.user.username, interaction.user.id);
                        return interaction.editReply('✅ Fee MM baru berhasil ditambahkan.');
                    } else {
                        const feeId = customId.replace('modal_mm_fee_edit_', '');
                        await configService.updateMMFee(feeId, data, interaction.user.username, interaction.user.id);
                        return interaction.editReply('✅ Fee MM berhasil diupdate.');
                    }
                } catch (e) {
                    return interaction.editReply(`❌ Gagal menyimpan data: ${e.message}`);
                }
            }

            if (customId === 'modal_limited_order') {
                await interaction.deferReply({ ephemeral: true });

                const robloxUsername = interaction.fields.getTextInputValue('limited_username');
                const item = interaction.fields.getTextInputValue('limited_item_name');
                const rawPrice = interaction.fields.getTextInputValue('limited_price');
                const notes = interaction.fields.getTextInputValue('limited_notes');

                const price = parseInt(rawPrice.replace(/\D/g, '')) || 0;

                if (price <= 0) {
                    return interaction.editReply('❌ Harga tidak valid.');
                }

                const session = {
                    type: 'limited',
                    robloxUsername,
                    item,
                    price,
                    amount: 0,
                    notes
                };

                try {
                    await createTicketFromSession(interaction, session, interaction.client);
                } catch (error) {
                    logger.error('[Limited Item Ticket Error]', error);
                    return interaction.editReply('❌ Terjadi kesalahan saat memproses pesanan.');
                }
                return;
            }

            if (customId.startsWith('modal_mm_order_')) {
                await interaction.deferReply({ ephemeral: true });
                const feeId = customId.replace('modal_mm_order_', '');
                
                const configService = require('../services/configService');
                const fees = await configService.getMMFees();
                const feeData = fees.find(f => f._id.toString() === feeId);
                
                if (!feeData) {
                    return interaction.editReply('❌ Data Fee MM tidak ditemukan. Silakan ulangi proses pemesanan.');
                }

                const buyer = interaction.fields.getTextInputValue('mm_buyer');
                const seller = interaction.fields.getTextInputValue('mm_seller');
                const item = interaction.fields.getTextInputValue('mm_item');
                let notes = '';
                try {
                    notes = interaction.fields.getTextInputValue('mm_notes');
                } catch (e) {}

                const minStr = `Rp${feeData.minAmount.toLocaleString('id-ID')}`;
                const maxStr = feeData.maxAmount >= 999999999 ? 'Ke Atas' : `Rp${feeData.maxAmount.toLocaleString('id-ID')}`;
                const selectedRange = `${minStr} - ${maxStr}`;

                // Create session
                const session = {
                    type: 'mm_rekber',
                    amount: 0, // Not selling robux
                    price: feeData.fee, // Default to fee (will be updated if buyer inputs actual price later, but for MM, the nominal is arbitrary within the range)
                    fee: feeData.fee,
                    selectedRange,
                    buyer,
                    seller,
                    item,
                    notes,
                    robloxUsername: buyer // required field by createTicketFromSession
                };

                const confirmEmbed = new EmbedBuilder()
                    .setTitle('🔍 Konfirmasi Order MM / Rekber')
                    .setDescription('Silakan pastikan seluruh informasi transaksi sudah benar sebelum melanjutkan.\n\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n👤 **Informasi Transaksi**')
                    .addFields(
                        { name: 'Buyer', value: `\`${buyer}\``, inline: true },
                        { name: 'Seller', value: `\`${seller}\``, inline: true },
                        { name: 'Barang / Item', value: `\`${item}\``, inline: false },
                        { name: 'Catatan', value: `\`${notes || '-'}\``, inline: false },
                        { name: '━━━━━━━━━━━━━━━━━━━━━━━━━━━━', value: '📦 **Informasi Pembayaran**', inline: false },
                        { name: 'Rentang Transaksi', value: `\`${selectedRange}\``, inline: true },
                        { name: 'Fee LyraBlox', value: `\`Rp${feeData.fee.toLocaleString('id-ID')}\``, inline: true }
                    )
                    .setFooter({ text: 'Apabila seluruh informasi sudah sesuai, silakan tekan tombol Konfirmasi Pesanan.' })
                    .setColor('#f59e0b');

                const confirmRow = new ActionRowBuilder().addComponents(
                    new ButtonBuilder().setCustomId(`confirm_order`).setLabel('✅ Konfirmasi Pesanan').setStyle(ButtonStyle.Success),
                    new ButtonBuilder().setCustomId(`cancel_order`).setLabel('✏️ Ubah Data').setStyle(ButtonStyle.Danger)
                );

                const reply = await interaction.editReply({ embeds: [confirmEmbed], components: [confirmRow] });

                const collector = reply.createMessageComponentCollector({
                    filter: i => i.user.id === interaction.user.id,
                    time: 300000 // 5 minutes
                });
                let confirmationInProgress = false;

                collector.on('collect', async i => {
                    await i.deferUpdate();
                    if (i.customId === 'cancel_order') {
                        collector.stop('cancelled');
                        return i.editReply({ content: '❌ Konfirmasi dibatalkan. Silakan ulangi proses pemesanan.', embeds: [], components: [] });
                    }
                    if (i.customId === 'confirm_order') {
                        if (confirmationInProgress) return;
                        confirmationInProgress = true;
                        collector.stop('confirmed');
                        return await createTicketFromSession(i, session, i.client);
                    }
                });

                collector.on('end', (collected, reason) => {
                    if (reason === 'time') {
                        interaction.editReply({ content: '⏳ Waktu konfirmasi habis. Silakan ulangi proses.', embeds: [], components: [] }).catch(() => {});
                    }
                });
                return;
            }

            // ==========================================
            // COPAY MODAL HANDLERS
            // ==========================================

            // Modal: copay_username_modal -> start timer immediately
            if (customId === 'copay_username_modal') {
                const robloxUsername = interaction.fields.getTextInputValue('roblox_username');
                const discordId = interaction.user.id;

                // Anti-duplicate
                const existing = await CopayEligibility.findOne({ discordId });
                if (existing) {
                    const unixEligible = Math.floor(existing.eligibleAt.getTime() / 1000);
                    return interaction.reply({ content: `❌ Timer Eligibility Anda sudah berjalan.\n🎯 Eligible pada: <t:${unixEligible}:F> (<t:${unixEligible}:R>)` });
                }

                const now = new Date();
                const eligibleAt = new Date(now.getTime() + (14 * 24 * 60 * 60 * 1000)); // 14 days

                const doc = new CopayEligibility({
                    discordId,
                    discordUsername: interaction.user.username,
                    robloxUsername,
                    startedAt: now,
                    eligibleAt
                });
                await doc.save();

                const unixStart = Math.floor(now.getTime() / 1000);
                const unixEligible = Math.floor(eligibleAt.getTime() / 1000);

                const timerEmbed = new EmbedBuilder()
                    .setTitle('⏳ ROBUX COMMUNITY ELIGIBILITY')
                    .setDescription(
                        `👤 **Roblox Username**\n${robloxUsername}\n\n` +
                        `📅 **Mulai Perhitungan**\n<t:${unixStart}:F> (<t:${unixStart}:R>)\n\n` +
                        `🎯 **Eligible Pada**\n<t:${unixEligible}:F> (<t:${unixEligible}:R>)\n\n` +
                        `━━━━━━━━━━━━━━━━━━━━━━\n` +
                        `**Progress**\n` +
                        `Status: 🟡 Waiting\n` +
                        `Progress: 0 / 14 Hari`
                    )
                    .setColor('#f1c40f')
                    .setFooter({ text: 'Bot akan memberi tahu Anda secara otomatis ketika telah memenuhi syarat.' });

                // Reply in DM with the timer embed
                return interaction.reply({ embeds: [timerEmbed] });
            }

            // Modal: copay_modal_order -> create ticket
            if (customId.startsWith('copay_modal_order:')) {
                const [, packageId, selectedAmount, selectedPrice] = customId.split(':');
                await interaction.deferReply({ ephemeral: true });
                const robloxUsername = interaction.fields.getTextInputValue('roblox_username');

                const pkg = await RobuxPackage.findById(packageId);
                if (!pkg) return interaction.editReply({ content: 'Paket tidak ditemukan.' });
                if (pkg.amount !== Number(selectedAmount) || pkg.price !== Number(selectedPrice)) {
                    return interaction.editReply({ content: 'Paket sudah berubah. Silakan pilih paket terbaru.' });
                }

                const session = {
                    type: 'copay',
                    amount: pkg.amount,
                    price: pkg.price,
                    robloxUsername
                };
                const confirmEmbed = new EmbedBuilder()
                    .setTitle('🔍 Konfirmasi Order Community Payout')
                    .setDescription('Pastikan username dan paket yang dipilih sudah benar sebelum membuat ticket.')
                    .addFields(
                        { name: '👤 Username Roblox', value: `\`${robloxUsername}\``, inline: true },
                        { name: '📦 Paket', value: `\`${pkg.amount.toLocaleString('id-ID')} Robux\``, inline: true },
                        { name: '💰 Total Pembayaran', value: `\`Rp${pkg.price.toLocaleString('id-ID')}\``, inline: true }
                    )
                    .setColor('#2ecc71');
                const confirmRow = new ActionRowBuilder().addComponents(
                    new ButtonBuilder().setCustomId('copay_confirm_order').setLabel('✅ Konfirmasi Pesanan').setStyle(ButtonStyle.Success),
                    new ButtonBuilder().setCustomId('copay_cancel_order').setLabel('❌ Batalkan').setStyle(ButtonStyle.Danger)
                );

                const reply = await interaction.editReply({ embeds: [confirmEmbed], components: [confirmRow] });
                const collector = reply.createMessageComponentCollector({
                    filter: buttonInteraction => buttonInteraction.user.id === interaction.user.id,
                    time: 300000
                });
                let confirmationInProgress = false;

                collector.on('collect', async buttonInteraction => {
                    try {
                        if (confirmationInProgress) {
                            return await buttonInteraction.deferUpdate().catch(() => {});
                        }
                        confirmationInProgress = true;
                        collector.stop(buttonInteraction.customId === 'copay_confirm_order' ? 'confirmed' : 'cancelled');

                        if (buttonInteraction.customId === 'copay_cancel_order') {
                            return await buttonInteraction.update({ content: '❌ Pesanan dibatalkan.', embeds: [], components: [] });
                        }

                        await buttonInteraction.deferUpdate();
                        await createTicketFromSession(buttonInteraction, session, buttonInteraction.client);
                    } catch (err) {
                        logger.error('[Copay Order Error]', err);
                        const errorReply = { content: '❌ Gagal membuat ticket. Silakan coba lagi nanti.', embeds: [], components: [] };
                        if (buttonInteraction.deferred || buttonInteraction.replied) {
                            await buttonInteraction.editReply(errorReply).catch(() => {});
                        } else {
                            await buttonInteraction.reply({ ...errorReply, ephemeral: true }).catch(() => {});
                        }
                    }
                });

                collector.on('end', (collected, reason) => {
                    if (reason === 'time') {
                        interaction.editReply({ content: '⏳ Waktu konfirmasi habis. Silakan ulangi proses.', embeds: [], components: [] }).catch(() => {});
                    }
                });
                return;
            }

            // ==========================================

            // 1. Robux Modal Order Submission (Vilog & Visend)
            
            if (customId.startsWith('vouch_modal_')) {
                const parts = customId.split('_');
                const rating = parseInt(parts[2]);
                const orderId = parts.slice(3).join('_');
                
                await interaction.deferReply({ ephemeral: true });

                const order = await Order.findOne({ orderId });
                if (!order || order.status !== 'success' || order.reviewGiven) {
                    return interaction.editReply('❌ Terjadi kesalahan atau Anda sudah pernah memberikan ulasan untuk pesanan ini.');
                }

                // Kalkulasi total harga dari seluruh pesanan di ticket yang sama (termasuk bulk orders)
                const allOrders = await Order.find({ channelId: order.channelId, status: 'success' });
                const totalPrice = allOrders.length > 0 ? allOrders.reduce((sum, o) => sum + o.price, 0) : order.price;

                let comment = interaction.fields.getTextInputValue('review_comment');
                if (!comment || comment.trim() === '') comment = 'Tidak memberikan komentar.';

                order.reviewGiven = true;
                order.rating = rating;
                order.comment = comment;
                order.reviewDate = new Date();
                await order.save();

                let stats = await ReviewStats.findOne({ id: 'global' });
                if (!stats) {
                    stats = new ReviewStats();
                }
                stats.totalReviews += 1;
                stats.stars[rating] += 1;
                
                // Recalculate average
                let totalScore = 0;
                for (let i = 1; i <= 5; i++) {
                    totalScore += (stats.stars[i] * i);
                }
                stats.averageRating = totalScore / stats.totalReviews;
                
                await stats.save();

                // Send to Vouch Channel
                const VOUCH_CHANNEL_ID = '1534629812629409952';
                const vouchChannel = await interaction.client.channels.fetch(VOUCH_CHANNEL_ID).catch(()=>null);
                
                if (vouchChannel) {
                    const starsStr = '⭐'.repeat(rating);
                    const embed = new EmbedBuilder()
                        .setTitle('⭐ LYRABLOX CUSTOMER REVIEW')
                        .setDescription('━━━━━━━━━━━━━━━━━━━━━━')
                        .addFields(
                            { name: '👤 Customer', value: `<@${order.userId}>`, inline: true },
                            { name: '⭐ Rating', value: starsStr, inline: true },
                            { name: '📦 Produk', value: order.productName, inline: true },
                            { name: '💰 Total Pembelian', value: `Rp ${totalPrice.toLocaleString('id-ID')}`, inline: true },
                            { name: '💬 Ulasan', value: comment, inline: false }
                        )
                        .setThumbnail(interaction.user.displayAvatarURL({ dynamic: true, size: 256 }))
                        .setFooter({ text: 'Terima kasih telah mempercayai LyraBlox ❤️' })
                        .setTimestamp();
                    
                    await vouchChannel.send({ embeds: [embed] }).catch(()=>{});
                }

                // If sent from ticket, try to disable buttons in the review panel message
                if (interaction.message && interaction.message.components) {
                    try {
                        const newRow = new ActionRowBuilder().addComponents(
                            new ButtonBuilder().setCustomId('x1').setLabel('Review Dikirim!').setStyle(ButtonStyle.Success).setDisabled(true)
                        );
                        await interaction.message.edit({ components: [newRow] });
                    } catch(e) {}
                }

                return interaction.editReply('✅ Terima kasih! Review Anda telah berhasil dikirim.');
            }

            if (customId.startsWith('vilog_modal_order:') || customId.startsWith('visend_modal_order:') || customId === 'visend_modal_custom' || customId.startsWith('boost_modal_order:')) {
                const isVisend = customId.startsWith('visend_modal_order:') || customId === 'visend_modal_custom';
                const isCustom = customId === 'visend_modal_custom';
                const isBoost = customId.startsWith('boost_modal_order:');

                console.log(`[DEBUG] Received modal submit with customId: ${customId}. isVisend: ${isVisend}, isBoost: ${isBoost}`);

                try {
                    await interaction.deferReply({ ephemeral: true });
                } catch(e) {
                    console.error('[DEBUG] deferReply failed:', e);
                    return; // Stop execution if it's already acknowledged
                }

                try {
                    let amount, price, boostType, packageLabel;
                    
                    if (isBoost) {
                        const [, bType, pLabel, pPrice] = customId.split(':');
                        boostType = bType;
                        packageLabel = pLabel;
                        price = parseInt(pPrice);
                        amount = packageLabel;
                    } else if (isCustom) {
                        const amountStr = interaction.fields.getTextInputValue('robux_amount');
                        if (!/^\d+$/.test(amountStr) || parseInt(amountStr) <= 0) {
                            return interaction.editReply('❌ Jumlah Robux tidak valid. Harap masukkan angka saja (tanpa titik/koma) dan lebih dari 0.');
                        }
                        amount = parseInt(amountStr);
                        const rawPrice = amount * 150;
                        price = Math.ceil(rawPrice / 500) * 500;
                    } else {
                        const [, amountStr, priceStr] = customId.split(':');
                        amount = amountStr === 'plus' ? 0 : parseInt(amountStr);
                        price = parseInt(priceStr);
                        packageLabel = amountStr === 'plus' ? 'ROBLOX PLUS' : null;
                    }

                    const robloxUsername = interaction.fields.getTextInputValue('roblox_username');
                    const robloxPassword = isBoost || isVisend
                        ? ''
                        : interaction.fields.getTextInputValue('roblox_password');

                    // Validasi Roblox Username
                    const userInfo = await getRobloxUserInfo(robloxUsername);
                    if (!userInfo.success) {
                        return interaction.editReply('❌ Username Roblox tidak ditemukan.\n\nSilakan periksa kembali Username yang Anda masukkan.\nPastikan penulisan Username sudah benar.');
                    }

                    // Build Session
                    const session = {
                        type: isBoost ? `boost_${boostType}` : (isVisend ? 'visend' : 'vilog'),
                        isCustom, amount, price, packageLabel,
                        robloxUsername: userInfo.username, 
                        robloxPassword, 
                        robloxId: userInfo.id,
                        displayName: userInfo.displayName,
                        avatarUrl: userInfo.avatarUrl
                    };

                    // Order Confirmation Embed
                    const confirmEmbed = new EmbedBuilder()
                        .setTitle('🔍 Konfirmasi Akun Roblox')
                        .setDescription('Silakan pastikan seluruh informasi akun dan pesanan sudah benar sebelum melanjutkan.\n\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n👤 **Informasi Akun**')
                        .addFields(
                            { name: 'Username', value: `\`${userInfo.username}\``, inline: true },
                            { name: 'Display Name', value: `\`${userInfo.displayName}\``, inline: true },
                            { name: 'User ID', value: `\`${userInfo.id}\``, inline: true },
                            { name: '━━━━━━━━━━━━━━━━━━━━━━━━━━━━', value: '📦 **Informasi Pesanan**', inline: false },
                            { name: 'Produk', value: `\`${isBoost ? (boostType === 'fishit' ? 'Boost Fishit' : 'Boost Kalb') : (isVisend ? 'Robux Via Send' : 'Robux Via Login')}\``, inline: true },
                            { name: 'Paket', value: `\`${isBoost ? packageLabel : (isCustom ? 'Custom' : (packageLabel || amount + ' Robux'))}\``, inline: true },
                            { name: 'Total Pembayaran', value: `\`Rp${price.toLocaleString('id-ID')}\``, inline: true },
                            { name: '━━━━━━━━━━━━━━━━━━━━━━━━━━━━', value: '\u200b', inline: false }
                        )
                        .setThumbnail(userInfo.avatarUrl || 'https://tr.rbxcdn.com/default-headshot')
                        .setFooter({ text: 'Apabila seluruh informasi sudah sesuai, silakan tekan tombol Konfirmasi Pesanan.' })
                        .setColor('#ffaa00');

                    const confirmRow = new ActionRowBuilder().addComponents(
                        new ButtonBuilder().setCustomId(`confirm_order`).setLabel('✅ Konfirmasi Pesanan').setStyle(ButtonStyle.Success),
                        new ButtonBuilder().setCustomId(`cancel_order`).setLabel('✏️ Ubah Data').setStyle(ButtonStyle.Danger),
                        new ButtonBuilder().setLabel('👤 Lihat Profil Roblox').setStyle(ButtonStyle.Link).setURL(`https://www.roblox.com/users/${userInfo.id}/profile`)
                    );

                    const reply = await interaction.editReply({ embeds: [confirmEmbed], components: [confirmRow] });

                    const collector = reply.createMessageComponentCollector({
                        filter: i => i.user.id === interaction.user.id,
                        time: 300000 // 5 minutes
                    });
                    let confirmationInProgress = false;

                    collector.on('collect', async i => {
                        await i.deferUpdate();
                        if (i.customId === 'cancel_order') {
                            collector.stop('cancelled');
                            return i.editReply({ content: '❌ Konfirmasi dibatalkan. Silakan ulangi proses pemesanan.', embeds: [], components: [] });
                        }
                        
                        if (i.customId === 'confirm_order') {
                            if (confirmationInProgress) return;
                            confirmationInProgress = true;
                            collector.stop('confirmed');
                            const productName = session.type === 'gig' ? 'Gift In Game' : (session.type === 'visend' ? 'Robux Via Send' : 'Robux Via Login');
                            const activeTicket = await Ticket.findOne({ ownerId: interaction.user.id, productName, status: 'open' });
                            if (activeTicket) {
                                let activeChannel = client.channels.cache.get(activeTicket.ticketId);
                                if (!activeChannel) {
                                    try {
                                        activeChannel = await client.channels.fetch(activeTicket.ticketId);
                                    } catch (err) {
                                        activeChannel = null;
                                    }
                                }
                                if (activeChannel) {
                                    await handleBulkOrder(i, session, activeTicket);
                                } else {
                                    // Channel was deleted manually, close orphaned ticket and orders
                                    await Ticket.updateOne({ _id: activeTicket._id }, { status: 'closed' });
                                    await Order.updateMany({ channelId: activeTicket.ticketId, status: 'pending' }, { status: 'closed' });
                                    await createTicketFromSession(i, session, client);
                                }
                            } else {
                                await createTicketFromSession(i, session, client);
                            }
                        }
                    });

                    collector.on('end', (collected, reason) => {
                        if (reason === 'time') {
                            interaction.editReply({ content: '❌ Waktu konfirmasi habis. Silakan ulangi pemesanan.', embeds: [], components: [] }).catch(() => {});
                        }
                    });
                    return;
                } catch (err) {
                    logger.error('[InteractionCreate] Error submitting Robux modal:', err);
                    return interaction.editReply('❌ Gagal memproses pesanan Anda.');
                }
            }

            // 2. Gift In Game (GIG) Price Check
            if (customId === 'gig_modal_check_price') {
                try {
                    await interaction.deferReply({ ephemeral: true });
                } catch (e) {
                    if (e.code === 40060 || e.code === 10062) return;
                    logger.error('[InteractionCreate] Error deferring GIG price check:', e);
                }

                try {
                    const amountStr = interaction.fields.getTextInputValue('gig_check_amount');
                    if (!/^\d+$/.test(amountStr) || parseInt(amountStr) <= 0) {
                        return interaction.editReply('❌ Jumlah Robux tidak valid. Masukkan angka saja tanpa titik atau koma.');
                    }

                    const amount = parseInt(amountStr);
                    const configService = require('../services/configService');
                    const config = await configService.getGlobalConfig();
                    const globalRate = config.gigRateGlobal || config.gigRate || 90;
                    const indoRate = config.gigRateIndo || config.gigRate || 95;
                    const globalPrice = Math.ceil(amount * globalRate / 500) * 500;
                    const indoPrice = Math.ceil(amount * indoRate / 500) * 500;

                    const resultEmbed = new EmbedBuilder()
                        .setTitle('💰 Hasil Cek Harga Gamepass')
                        .setDescription(
                            `**Total Robux:** ${amount.toLocaleString('id-ID')} Robux\n\n` +
                            `🌐 **REGION GLOBAL**\n` +
                            `• Rate: Rp ${globalRate.toLocaleString('id-ID')} / Robux\n` +
                            `• Total Harga: Rp ${globalPrice.toLocaleString('id-ID')}\n\n` +
                            `🇮🇩 **REGION INDO**\n` +
                            `• Rate: Rp ${indoRate.toLocaleString('id-ID')} / Robux\n` +
                            `• Total Harga: Rp ${indoPrice.toLocaleString('id-ID')}\n\n` +
                            `—\n` +
                            `📌 Untuk melakukan pembelian, pilih tombol **GIG Region** yang sesuai.`
                        )
                        .setColor('#f43f5e')
                        .setFooter({ text: 'LyraBlox • Perhitungan dibulatkan ke atas kelipatan Rp500' })
                        .setTimestamp();

                    return interaction.editReply({ embeds: [resultEmbed] });
                } catch (err) {
                    logger.error('[InteractionCreate] Error calculating GIG price:', err);
                    return interaction.editReply('❌ Gagal menghitung harga. Silakan coba kembali.');
                }
            }

            // 2. Gift In Game (GIG) Modal Order Submission
            if (customId === 'gig_modal_order' || customId.startsWith('gig_modal_order:')) {
                if (interaction.replied || interaction.deferred) return;
                try {
                    await interaction.deferReply({ ephemeral: true });
                } catch (e) {
                    if (e.code === 40060 || e.code === 10062) return;
                    console.error('Error deferring GIG modal:', e);
                }

                try {
                    const setting = await getStoreSetting();
                    if (setting.products?.gift_in_game?.enabled === false) {
                        return interaction.editReply('❌ Mohon maaf, layanan ini sedang tidak menerima pesanan.');
                    }

                    const gameLink = interaction.fields.getTextInputValue('gig_game_link');
                    const gamepassName = interaction.fields.getTextInputValue('gig_gamepass_name');
                    const amountStr = interaction.fields.getTextInputValue('gig_robux_amount');
                    const robloxUsername = interaction.fields.getTextInputValue('roblox_username');

                    if (!/^\d+$/.test(amountStr) || parseInt(amountStr) <= 0) {
                        return interaction.editReply('❌ Jumlah Robux tidak valid. Harap masukkan angka saja (tanpa titik/koma) dan lebih dari 0.');
                    }
                    const amount = parseInt(amountStr);
                    const configService = require('../services/configService');
                    const config = await configService.getGlobalConfig();
                    const gigRegion = customId.endsWith(':indo') ? 'indo' : 'global';
                    const rate = gigRegion === 'indo'
                        ? (config.gigRateIndo || config.gigRate || 95)
                        : (config.gigRateGlobal || config.gigRate || 90);
                    
                    let price = amount * rate;
                    price = Math.ceil(price / 500) * 500;

                    // Validasi Roblox Username
                    const userInfo = await getRobloxUserInfo(robloxUsername);
                    if (!userInfo.success) {
                        return interaction.editReply('❌ Username Roblox tidak ditemukan.\n\nSilakan periksa kembali Username yang Anda masukkan.\nPastikan penulisan Username sudah benar.');
                    }

                    // Build Session
                    const session = {
                        type: 'gig', amount, price, rate, gigRegion, gameLink, gamepassName,
                        robloxUsername: userInfo.username, robloxId: userInfo.id, displayName: userInfo.displayName, avatarUrl: userInfo.avatarUrl
                    };

                    // Order Confirmation Embed for GIG
                    const confirmEmbed = new EmbedBuilder()
                        .setTitle('🔍 Konfirmasi Akun Roblox (Gift In Game)')
                        .setDescription('Silakan pastikan seluruh informasi akun dan pesanan sudah benar sebelum melanjutkan.\n\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n👤 **Informasi Akun**')
                        .addFields(
                            { name: 'Username', value: `\`${userInfo.username}\``, inline: true },
                            { name: 'Display Name', value: `\`${userInfo.displayName}\``, inline: true },
                            { name: 'User ID', value: `\`${userInfo.id}\``, inline: true },
                            { name: '━━━━━━━━━━━━━━━━━━━━━━━━━━━━', value: '📦 **Informasi Pesanan**', inline: false },
                            { name: 'Game / Map', value: `\`${gameLink}\``, inline: true },
                            { name: 'Gamepass', value: `\`${gamepassName}\``, inline: true },
                            { name: 'Harga Gamepass', value: `\`${amount} Robux\``, inline: true },
                            { name: 'Total Pembayaran', value: `\`Rp${price.toLocaleString('id-ID')}\``, inline: true },
                            { name: '━━━━━━━━━━━━━━━━━━━━━━━━━━━━', value: '\u200b', inline: false }
                        )
                        .setThumbnail(userInfo.avatarUrl || 'https://tr.rbxcdn.com/default-headshot')
                        .setFooter({ text: 'Apabila seluruh informasi sudah sesuai, silakan tekan tombol Konfirmasi Pesanan.' })
                        .setColor('#f43f5e');

                    const confirmRow = new ActionRowBuilder().addComponents(
                        new ButtonBuilder().setCustomId(`confirm_order`).setLabel('✅ Konfirmasi Pesanan').setStyle(ButtonStyle.Success),
                        new ButtonBuilder().setCustomId(`cancel_order`).setLabel('✏️ Ubah Data').setStyle(ButtonStyle.Danger),
                        new ButtonBuilder().setLabel('👤 Lihat Profil Roblox').setStyle(ButtonStyle.Link).setURL(`https://www.roblox.com/users/${userInfo.id}/profile`)
                    );

                    const reply = await interaction.editReply({ embeds: [confirmEmbed], components: [confirmRow] });

                    const collector = reply.createMessageComponentCollector({
                        filter: i => i.user.id === interaction.user.id,
                        time: 300000 // 5 minutes
                    });

                    collector.on('collect', async i => {
                        await i.deferUpdate();
                        if (i.customId === 'cancel_order') {
                            collector.stop('cancelled');
                            return i.editReply({ content: '❌ Konfirmasi dibatalkan. Silakan ulangi proses pemesanan.', embeds: [], components: [] });
                        }
                        
                        if (i.customId === 'confirm_order') {
                            collector.stop('confirmed');
                            const productName = session.type === 'gig' ? 'Gift In Game' : (session.type === 'visend' ? 'Robux Via Send' : 'Robux Via Login');
                            const activeTicket = await Ticket.findOne({ ownerId: interaction.user.id, productName, status: 'open' });
                            if (activeTicket) {
                                let activeChannel = client.channels.cache.get(activeTicket.ticketId);
                                if (!activeChannel) {
                                    try {
                                        activeChannel = await client.channels.fetch(activeTicket.ticketId);
                                    } catch (err) {
                                        activeChannel = null;
                                    }
                                }
                                if (activeChannel) {
                                    await handleBulkOrder(i, session, activeTicket);
                                } else {
                                    // Channel was deleted manually, close orphaned ticket and orders
                                    await Ticket.updateOne({ _id: activeTicket._id }, { status: 'closed' });
                                    await Order.updateMany({ channelId: activeTicket.ticketId, status: 'pending' }, { status: 'closed' });
                                    await createTicketFromSession(i, session, client);
                                }
                            } else {
                                await createTicketFromSession(i, session, client);
                            }
                        }
                    });

                    collector.on('end', (collected, reason) => {
                        if (reason === 'time') {
                            interaction.editReply({ content: '❌ Waktu konfirmasi habis. Silakan ulangi pemesanan.', embeds: [], components: [] }).catch(() => {});
                        }
                    });
                    return;
                } catch (err) {
                    logger.error('[InteractionCreate] Error submitting GIG modal:', err);
                    return interaction.editReply('❌ Terjadi kesalahan saat memproses pesanan.');
                }
            }
            // Roblox Verification Modal Submit
            if (customId === 'verify_modal') {
                await interaction.deferReply({ ephemeral: true });

                const robloxUsername = interaction.fields.getTextInputValue('roblox_username');
                const discordId = interaction.user.id;

                try {
                    const verification = await verifyRobloxUsername(robloxUsername);
                    if (!verification.success) {
                        return interaction.editReply('❌ Username Roblox tidak ditemukan.');
                    }

                    const groupId = await settingsService.get('roblox_group_id', process.env.GROUP_ID);
                    if (!groupId) {
                        return interaction.editReply('❌ Sistem belum dikonfigurasi sepenuhnya (roblox_group_id belum diset). Harap hubungi Admin.');
                    }

                    const rankInGroup = await noblox.getRankInGroup(parseInt(groupId), verification.id).catch(() => 0);
                    if (rankInGroup === 0) {
                        return interaction.editReply(`❌ Akun **${verification.username}** belum bergabung ke grup Roblox kami.\nSilakan join grup terlebih dahulu, lalu verifikasi ulang.`);
                    }

                    let userRecord = await User.findOne({ discordId });
                    if (!userRecord) {
                        userRecord = await User.create({
                            discordId,
                            robloxId: verification.id,
                            robloxUsername: verification.username,
                            verified: true,
                            eligibleForPayout: false
                        });
                    } else {
                        userRecord.robloxId = verification.id;
                        userRecord.robloxUsername = verification.username;
                        userRecord.verified = true;
                    }

                    const joinedAt = userRecord.createdAt || new Date();
                    const diffTime = Math.abs(new Date() - joinedAt);
                    const diffDays = Math.floor(diffTime / (1000 * 60 * 60 * 24));

                    const isEligible = diffDays >= 14;
                    userRecord.eligibleForPayout = isEligible;
                    await userRecord.save();

                    const brandingName = await settingsService.get('branding_name', 'LyraBlox');
                    let dmMessage = `✅ **Roblox account berhasil diverifikasi sebagai ${verification.username}** (ID: ${verification.id})\n\n` +
                                    `📅 Kamu sudah terdaftar di sistem kami selama **${diffDays} hari**.\n`;

                    if (isEligible) {
                        dmMessage += `🎉 **Selamat!** Kamu sudah memenuhi syarat durasi bergabung (14 hari) untuk menerima Robux Payout.`;
                        const roleId = await settingsService.get('eligible_role_id', process.env.ELIGIBLE_ROLE_ID);
                        if (roleId) {
                            try {
                                await interaction.member.roles.add(roleId);
                            } catch (err) {
                                console.error('Failed to add role:', err);
                            }
                        }
                    } else {
                        dmMessage += `⏳ Kamu masih belum memenuhi syarat durasi bergabung 14 hari. Sisa waktu: **${14 - diffDays} hari** lagi.`;
                    }

                    // Log to payout log channel
                    const payoutChannelId = await settingsService.get('payout_log_channel_id', '1518214414254211202');
                    const payoutChannel = await client.channels.fetch(payoutChannelId).catch(() => null);
                    if (payoutChannel) {
                        const playerInfo = await noblox.getPlayerInfo(verification.id).catch(() => null);
                        if (playerInfo) {
                            const accCreatedDate = new Date(playerInfo.joinDate);
                            const accAgeDays = playerInfo.age || 0;
                            const accAgeYears = Math.floor(accAgeDays / 365);
                            const accAgeMonths = Math.floor((accAgeDays % 365) / 30);
                            const accAgeRemainingDays = (accAgeDays % 365) % 30;
                            const accAgeString = `${accAgeDays} days • ${accAgeYears > 0 ? accAgeYears + ' yr ' : ''}${accAgeMonths} mo ${accAgeRemainingDays} d`;

                            const eligibleDate = new Date();
                            eligibleDate.setDate(eligibleDate.getDate() + 14);

                            const monitorEmbed = new EmbedBuilder()
                                .setTitle(`Community Monitor • ${brandingName}`)
                                .setDescription(`${playerInfo.displayName} ( @${playerInfo.username} )\n✅ Member Joined the Community`)
                                .setThumbnail(`https://www.roblox.com/headshot-thumbnail/image?userId=${verification.id}&width=420&height=420&format=png`)
                                .addFields(
                                    { name: '🆔 Username', value: `@${playerInfo.username}`, inline: true },
                                    { name: '👤 User ID', value: `${verification.id}`, inline: true },
                                    { name: '📅 Account Created', value: `<t:${Math.floor(accCreatedDate.getTime() / 1000)}:f>`, inline: true },
                                    { name: '⏳ Account Age', value: accAgeString, inline: true },
                                    { name: '📥 Join Community Date', value: `<t:${Math.floor(Date.now() / 1000)}:f>`, inline: true },
                                    { name: '✅ Eligible Date (+14 Days)', value: `<t:${Math.floor(eligibleDate.getTime() / 1000)}:f>`, inline: true }
                                )
                                .setFooter({ text: `${brandingName} • Join Event`, iconURL: interaction.guild.iconURL() })
                                .setColor('#2b2d31')
                                .setTimestamp();

                            const row = new ActionRowBuilder().addComponents(
                                new ButtonBuilder()
                                    .setCustomId(`check_eligibility_${interaction.user.id}`)
                                    .setLabel('🔄 Update Status Payout')
                                    .setStyle(ButtonStyle.Primary)
                            );

                            await payoutChannel.send({ content: `<@${interaction.user.id}> telah bergabung dan diverifikasi!`, embeds: [monitorEmbed], components: [row] }).catch(() => {});
                        }
                    }

                    try {
                        await interaction.user.send(dmMessage);
                        await interaction.editReply('✅ Verifikasi berhasil diproses! Silakan cek pesan masuk (DM) Anda dari bot ini.');
                    } catch (dmError) {
                        await interaction.editReply(`✅ Verifikasi berhasil! Namun bot tidak dapat mengirimkan DM ke akun Anda (DM ditutup).\n\n${dmMessage}`);
                    }
                } catch (error) {
                    console.error('Verify error:', error);
                    await interaction.editReply('❌ Terjadi kesalahan saat memverify akun Anda.');
                }
                return;
            }

            // Dynamic Product Modal Submit
            if (customId.startsWith('submit_product_buy:')) {
                const productId = customId.replace('submit_product_buy:', '');
                await interaction.deferReply({ ephemeral: true });

                try {
                    const product = await Product.findById(productId);
                    if (!product || !product.active) {
                        return interaction.editReply('❌ Produk tidak ditemukan atau sudah tidak aktif.');
                    }

                    const details = {};
                    let qty = 1;
                    let qtyFieldId = null;

                    for (const field of product.fields) {
                        const answer = interaction.fields.getTextInputValue(field.customId);
                        details[field.label] = answer;

                        if (/quantity|amount|robux|jumlah/i.test(field.customId)) {
                            qtyFieldId = field.customId;
                            const parsedQty = parseInt(answer);
                            if (!isNaN(parsedQty) && parsedQty > 0) {
                                qty = parsedQty;
                            }
                        }
                    }

                    if (product.pricingType === 'PER_ROBUX') {
                        if (!qtyFieldId) {
                            return interaction.editReply('❌ Konfigurasi modal salah: Tidak ada input field untuk jumlah Robux.');
                        }
                        const answer = interaction.fields.getTextInputValue(qtyFieldId);
                        const parsedQty = parseInt(answer);
                        if (isNaN(parsedQty) || parsedQty <= 0) {
                            return interaction.editReply('❌ Jumlah pembelian Robux harus berupa angka yang valid.');
                        }
                        qty = parsedQty;
                    }

                    let subtotal = 0;
                    let rounding = 0;
                    let totalPay = 0;

                    if (product.pricingType === 'PER_ROBUX') {
                        subtotal = qty * product.price;
                        totalPay = Math.ceil(subtotal / 500) * 500;
                        rounding = totalPay - subtotal;
                    } else {
                        if (qtyFieldId) {
                            subtotal = qty * product.price;
                            totalPay = subtotal;
                        } else {
                            subtotal = product.price;
                            totalPay = subtotal;
                        }
                        rounding = 0;
                    }

                    const totalOrders = await Order.countDocuments();
                    const orderId = `LB-${String(totalOrders + 1).padStart(6, '0')}`;

                    let categoryId = product.categoryId;
                    if (!categoryId) {
                        categoryId = await settingsService.get('global_ticket_category_id');
                    }
                    
                    const ticketCategory = categoryId ? await interaction.guild.channels.fetch(categoryId).catch(() => null) : null;

                    const staffRoleId = await settingsService.get('staff_role_id');
                    const adminRoleId = await settingsService.get('admin_role_id');
                    const ownerRoleId = await settingsService.get('owner_role_id');

                    const permissions = [
                        { id: interaction.guild.id, deny: ['ViewChannel'] },
                        { id: interaction.user.id, allow: ['ViewChannel', 'SendMessages', 'ReadMessageHistory'] },
                        { id: client.user.id, allow: ['ViewChannel', 'SendMessages', 'ReadMessageHistory', 'ManageChannels'] }
                    ];

                    const targetStaffRole = product.staffRoleId || staffRoleId;
                    if (targetStaffRole) {
                        permissions.push({ id: targetStaffRole, allow: ['ViewChannel', 'SendMessages', 'ReadMessageHistory'] });
                    }
                    if (adminRoleId && adminRoleId !== targetStaffRole) {
                        permissions.push({ id: adminRoleId, allow: ['ViewChannel', 'SendMessages', 'ReadMessageHistory'] });
                    }
                    if (ownerRoleId && ownerRoleId !== targetStaffRole && ownerRoleId !== adminRoleId) {
                        permissions.push({ id: ownerRoleId, allow: ['ViewChannel', 'SendMessages', 'ReadMessageHistory'] });
                    }

                    const channelName = `buy-${product.name.toLowerCase().replace(/[^a-z0-9]/g, '-')}-${interaction.user.username}`;
                    const channel = await interaction.guild.channels.create({
                        name: channelName,
                        type: 0,
                        parent: ticketCategory ? ticketCategory.id : null,
                        permissionOverwrites: permissions
                    });

                    await Order.create({
                        orderId,
                        userId: interaction.user.id,
                        productName: product.pricingType === 'PER_ROBUX' ? `${product.name} (x${qty})` : product.name,
                        price: totalPay,
                        subtotal,
                        rounding,
                        status: 'pending',
                        channelId: channel.id,
                        details,
                        snapshot: {
                            productType: product.name,
                            productName: product.name,
                            amount: qty,
                            price: product.price,
                            rate: null,
                            timestamp: Date.now()
                        }
                    });

                    await Ticket.create({
                        ticketId: channel.id,
                        ownerId: interaction.user.id,
                        productId: product._id,
                        productName: product.name,
                        orderId,
                        status: 'open'
                    });

                    // Update Voice Status
                    const voiceStatusService = require('../services/voiceStatusService');
                    voiceStatusService.updateAllVoiceStatuses(interaction.client);
                    const brandingName = await settingsService.get('branding_name', 'LyraBlox');
                    const title = product.embed.title || `Beli ${product.name}`;
                    const description = product.embed.description || `Halo ${interaction.user}, terima kasih telah memesan produk ini!`;
                    const color = product.embed.color || '#0099ff';
                    const thumbnail = product.embed.thumbnail;
                    const banner = product.embed.banner;
                    const footer = product.embed.footer || `${brandingName} Store`;

                    const ticketEmbed = new EmbedBuilder()
                        .setTitle(title)
                        .setDescription(description)
                        .setColor(color)
                        .setFooter({ text: footer })
                        .setTimestamp();

                    if (thumbnail) ticketEmbed.setThumbnail(thumbnail);
                    if (banner) ticketEmbed.setImage(banner);

                    let modalResponsesStr = '';
                    for (const [label, answer] of Object.entries(details)) {
                        modalResponsesStr += `• **${label}:** ${answer}\n`;
                    }
                    ticketEmbed.addFields({ name: '📋 Data Formulir:', value: modalResponsesStr || 'Tidak ada data formulir.' });

                    let priceBreakdownStr = '';
                    if (product.pricingType === 'PER_ROBUX') {
                        priceBreakdownStr = `• **Robux:** ${qty.toLocaleString('id-ID')}\n` +
                                            `• **Harga / Robux:** Rp ${product.price.toLocaleString('id-ID')}\n` +
                                            `• **Subtotal:** Rp ${subtotal.toLocaleString('id-ID')}\n` +
                                            `• **Pembulatan:** +Rp ${rounding.toLocaleString('id-ID')}\n` +
                                            `━━━━━━━━━━━━━━━━━━━━━━\n` +
                                            `• **Total Bayar:** **Rp ${totalPay.toLocaleString('id-ID')}**`;
                    } else {
                        if (qtyFieldId) {
                            priceBreakdownStr = `• **Jumlah:** ${qty}\n` +
                                                `• **Harga Satuan:** Rp ${product.price.toLocaleString('id-ID')}\n` +
                                                `━━━━━━━━━━━━━━━━━━━━━━\n` +
                                                `• **Total Bayar:** **Rp ${totalPay.toLocaleString('id-ID')}**`;
                        } else {
                            priceBreakdownStr = `• **Total Bayar:** **Rp ${totalPay.toLocaleString('id-ID')}**`;
                        }
                    }

                    ticketEmbed.addFields({ name: '💵 Rincian Pembayaran:', value: priceBreakdownStr });

                    const row = new ActionRowBuilder().addComponents(
                        new ButtonBuilder().setCustomId(`order_deliver_${orderId}`).setLabel('Mark Delivered').setStyle(ButtonStyle.Success),
                        new ButtonBuilder().setCustomId(`order_cancel_${orderId}`).setLabel('Cancel Order').setStyle(ButtonStyle.Secondary),
                        new ButtonBuilder().setCustomId('ticket_close').setLabel('Close Ticket').setStyle(ButtonStyle.Danger)
                    );

                    const staffMention = targetStaffRole ? `<@&${targetStaffRole}>` : '';
                    const adminMention = adminRoleId ? `<@&${adminRoleId}>` : '';
                    await channel.send({ content: `${interaction.user} | ${staffMention} ${adminMention}`, embeds: [ticketEmbed], components: [row] });

                    await interaction.editReply(`✅ Tiket pesanan berhasil dibuat! Silakan masuk ke: ${channel}`);
                } catch (err) {
                    logger.error('[InteractionCreate] Error submitting dynamic buy modal:', err);
                    return interaction.editReply('❌ Terjadi kesalahan saat memproses pesanan Anda.');
                }
            }
        }

        if (interaction.isModalSubmit()) {
            if (interaction.customId.startsWith('modal_pricelist_')) {
                const pricelistHandler = require('./pricelistInteractionHandler');
                return await pricelistHandler.handleModalSubmit(interaction);
            }

            if (interaction.customId === 'modal_inventory_management') {
                const gigStockStr = interaction.fields.getTextInputValue('input_gig_stock');
                const sendStockStr = interaction.fields.getTextInputValue('input_send_stock');

                const gigStock = parseInt(gigStockStr.replace(/[^0-9]/g, '')) || 0;
                const sendStock = parseInt(sendStockStr.replace(/[^0-9]/g, '')) || 0;

                const configService = require('../services/configService');
                
                try {
                    await configService.updateInventory('GIG', gigStock, interaction.user.username, interaction.user.id);
                    await configService.updateInventory('SEND', sendStock, interaction.user.username, interaction.user.id);
                    
                    // Force Voice Sync immediately for responsiveness
                    const voiceStatusService = require('../services/voiceStatusService');
                    voiceStatusService.updateAllVoiceStatuses(interaction.client);
                    
                    // Refresh Dashboard message
                    const { buildDashboardMessage } = require('../services/storeService');
                    const newDashboard = await buildDashboardMessage(interaction.client);
                    
                    // We need to fetch the original message to edit it, or just use interaction.update() if we clicked the button
                    // Wait, this is a modal submit from the button. So update() edits the message where the button was.
                    await interaction.update({ embeds: newDashboard.embeds, components: newDashboard.components });
                } catch (err) {
                    logger.error('[Dashboard] Error updating inventory:', err);
                    await interaction.reply({ content: '❌ Terjadi kesalahan saat menyimpan Inventory.', ephemeral: true });
                }
            } else if (interaction.customId === 'modal_gig_config') {
                const globalRate = parseInt(interaction.fields.getTextInputValue('input_gig_rate_global').replace(/[^0-9]/g, ''));
                const indoRate = parseInt(interaction.fields.getTextInputValue('input_gig_rate_indo').replace(/[^0-9]/g, ''));
                
                if (isNaN(globalRate) || globalRate <= 0 || isNaN(indoRate) || indoRate <= 0) {
                    return interaction.reply({ content: '❌ Rate GIG tidak valid. Masukkan angka Global dan Indo yang lebih besar dari 0.', ephemeral: true });
                }

                const configService = require('../services/configService');
                
                try {
                    await configService.updateGigRates(globalRate, indoRate, interaction.user.username, interaction.user.id);
                    
                    // Force Voice Sync immediately for responsiveness
                    const voiceStatusService = require('../services/voiceStatusService');
                    voiceStatusService.updateAllVoiceStatuses(interaction.client);
                    
                    // Refresh Dashboard message
                    const { buildDashboardMessage } = require('../services/storeService');
                    const newDashboard = await buildDashboardMessage(interaction.client);
                    
                    // Sync GIG Panel
                    const robuxService = require('../services/robuxService');
                    await robuxService.syncGigPanel(interaction.client);

                    const pricelistService = require('../services/pricelistService');
                    await pricelistService.publishPanel(interaction.client, '1562746683081752648');

                    await interaction.update({ embeds: newDashboard.embeds, components: newDashboard.components });
                } catch (err) {
                    logger.error('[Dashboard] Error updating GIG Rate:', err);
                    await interaction.reply({ content: '❌ Terjadi kesalahan saat menyimpan GIG Rate.', ephemeral: true });
                }
            } else if (interaction.customId === 'modal_product_management') {
                await interaction.deferReply({ ephemeral: true });
                const rawPackages = interaction.fields.getTextInputValue('input_packages');
                const productType = interaction.fields.getTextInputValue('input_product_type'); // We use a hidden-like text input for type

                const lines = rawPackages.split('\n').map(l => l.trim()).filter(l => l.length > 0);
                const newPackages = [];
                let order = 1;
                for (const line of lines) {
                    // Expecting format: Robux=Price or Robux:Price or Robux-Price
                    const parts = line.split(/[=:\-]/);
                    if (parts.length === 2) {
                        const amount = parseInt(parts[0].replace(/[^0-9]/g, ''));
                        const price = parseInt(parts[1].replace(/[^0-9]/g, ''));
                        if (!isNaN(amount) && !isNaN(price)) {
                            newPackages.push({ type: productType, amount, price, displayOrder: order++, isActive: true });
                        }
                    }
                }

                if (newPackages.length === 0) {
                    return interaction.editReply({ content: '❌ Format paket tidak valid. Gunakan format: Robux=Harga\nContoh:\n80=16000\n160=32000' });
                }

                const configService = require('../services/configService');
                const RobuxPackage = require('../models/RobuxPackage');

                try {
                    const normalizedType = configService.normalizeProductType ? configService.normalizeProductType(productType) : productType.toLowerCase();

                    await RobuxPackage.updateMany({ type: normalizedType }, { isActive: false });
                    
                    for (const pkgData of newPackages) {
                        await configService.createProductPackage(normalizedType, pkgData, interaction.user.username, interaction.user.id);
                    }

                    const robuxService = require('../services/robuxService');
                    if (robuxService.refreshProductPanel) {
                        await robuxService.refreshProductPanel(interaction.client, normalizedType);
                    } else {
                        if (normalizedType === 'vilog') await robuxService.syncVilogPanel(interaction.client);
                        if (normalizedType === 'visend') await robuxService.syncVisendPanel(interaction.client);
                    }
                    
                    await interaction.editReply({ content: `✅ Pricelist untuk ${productType} berhasil diperbarui!` });
                } catch (err) {
                    logger.error(`[Dashboard] Error updating product packages for ${productType}:`, err);
                    await interaction.editReply({ content: '❌ Terjadi kesalahan saat memperbarui Pricelist.' });
                }
            }
        }

        if (interaction.isStringSelectMenu()) {
            if (interaction.customId === 'dashboard_select_product_type') {
                const productType = interaction.values[0];
                const configService = require('../services/configService');
                
                // Fetch existing active packages to pre-fill the modal
                const packages = await configService.getProductPackages(productType);
                let currentText = packages.map(p => `${p.amount}=${p.price}`).join('\n');
                if (!currentText) currentText = '80=16000\n160=32000';

                const modal = new ModalBuilder()
                    .setCustomId('modal_product_management')
                    .setTitle(`Kelola Pricelist: ${productType}`);

                const typeInput = new TextInputBuilder()
                    .setCustomId('input_product_type')
                    .setLabel('Product Type (JANGAN DIUBAH)')
                    .setStyle(TextInputStyle.Short)
                    .setValue(productType)
                    .setRequired(true);

                const packagesInput = new TextInputBuilder()
                    .setCustomId('input_packages')
                    .setLabel('Format: Robux=Harga (Satu per baris)')
                    .setStyle(TextInputStyle.Paragraph)
                    .setValue(currentText)
                    .setRequired(true);

                modal.addComponents(
                    new ActionRowBuilder().addComponents(typeInput),
                    new ActionRowBuilder().addComponents(packagesInput)
                );

                return await interaction.showModal(modal);
            }
        }
        } catch (error) {
            console.error('[Interaction Error] Unhandled interaction error:', error);
            const replyOpts = { content: '❌ Terjadi kesalahan sistem saat memproses permintaan Anda.', ephemeral: true };
            try {
                if (!interaction.replied && !interaction.deferred) {
                    await interaction.reply(replyOpts).catch(() => {});
                } else if (interaction.deferred) {
                    await interaction.editReply(replyOpts).catch(() => {});
                } else {
                    await interaction.followUp(replyOpts).catch(() => {});
                }
            } catch (e) {
                logger.error('[InteractionCreate] Unhandled interaction error:', e);
            }
        }
    },
    recoverScheduledTicketArchives
};
