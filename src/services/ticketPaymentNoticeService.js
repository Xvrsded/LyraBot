const Ticket = require('../models/Ticket');
const { EmbedBuilder } = require('discord.js');
const logger = require('../utils/logger');

const PAYMENT_NOTICE_TITLE = '📝 Wajib Baca Sebelum Bayar';
const PAYMENT_NOTICE = [
    '1. Pembayaran ke QRIS maksimal Rp500.000 sekali bayar. Transaksi di atas Rp500.000 WAJIB split pay atau 1x bayar + biaya 0,35%.',
    '2. Pembayaran ke GoPay (dari bank/e-wallet lain) WAJIB tambah Rp1.000 ya.',
    '3. Pastikan nominal pembayaran sudah sesuai dengan total & S&K yang berlaku.',
    '4. Setelah bayar: kirim bukti SS/foto bayarnya di sini, lalu tunggu Staff konfirmasi.'
].join('\n');
const BULK_PAYMENT_METHODS = '📷 **QRIS:** Scan kode QR di bawah ini.\n🟦 **GoPay:** `081393625527`\n🏦 **BCA:** `4561218981`';

async function updateOpenTicketPaymentNotices(client) {
    const tickets = await Ticket.find({ status: 'open' }).select('ticketId').lean();
    let updatedCount = 0;

    for (const ticket of tickets) {
        try {
            let channel;
            try {
                channel = await client.channels.fetch(ticket.ticketId);
            } catch (error) {
                logger.warn(`[Ticket Payment Notice] Could not fetch ticket ${ticket.ticketId}:`, error);
                continue;
            }
            if (!channel || !channel.isTextBased() || !channel.messages) continue;

            const messages = await channel.messages.fetch({ limit: 100 });
            for (const message of messages.values()) {
                if (message.author.id !== client.user.id || message.embeds.length === 0) continue;

                let changed = false;
                const embeds = message.embeds.map(embed => {
                    if (!embed.fields?.length) return embed;

                    let embedChanged = false;
                    const updatedFields = embed.fields.map(field => {
                        const isPaymentNotice = field.name === '📝 Catatan Pembayaran' ||
                            field.name === '📝 Syarat & Ketentuan (S&K)' ||
                            field.name.includes('Wajib Baca Sebelum Bayar');
                        if (isPaymentNotice && (field.name !== PAYMENT_NOTICE_TITLE || field.value !== PAYMENT_NOTICE)) {
                            embedChanged = true;
                            return { name: PAYMENT_NOTICE_TITLE, value: PAYMENT_NOTICE, inline: false };
                        }

                        if (
                            embed.title === '🛒 Pesanan Tambahan Diterima' &&
                            (field.name === '💳 Pembayaran QRIS' || field.name === '💳 Metode Pembayaran') &&
                            field.value !== BULK_PAYMENT_METHODS
                        ) {
                            embedChanged = true;
                            return { name: '💳 Metode Pembayaran', value: BULK_PAYMENT_METHODS, inline: false };
                        }
                        return field;
                    });

                    if (!embedChanged) return embed;
                    changed = true;
                    return EmbedBuilder.from(embed).setFields(updatedFields);
                });

                if (changed) {
                    try {
                        await message.edit({ embeds });
                        updatedCount++;
                    } catch (error) {
                        logger.warn(`[Ticket Payment Notice] Failed to update message ${message.id} in ticket ${ticket.ticketId}:`, error);
                    }
                }
            }
        } catch (error) {
            logger.warn(`[Ticket Payment Notice] Failed to update ticket ${ticket.ticketId}:`, error);
        }
    }

    logger.info(`[Ticket Payment Notice] Updated payment notes in ${updatedCount} open ticket(s).`);
}

module.exports = {
    PAYMENT_NOTICE_TITLE,
    PAYMENT_NOTICE,
    BULK_PAYMENT_METHODS,
    updateOpenTicketPaymentNotices
};
