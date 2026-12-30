const Ticket = require('../models/Ticket');
const { EmbedBuilder } = require('discord.js');
const logger = require('../utils/logger');

const PAYMENT_NOTICE_TITLE = '<a:wiuwiu:920172869546283018> Wajib Baca Sebelum Bayar';
const PAYMENT_NOTICE = [
    '1. Pembayaran ke QRIS maksimal Rp500.000 sekali bayar. Transaksi di atas Rp500.000 WAJIB split pay atau 1x bayar + biaya 0,35%.',
    '2. Pembayaran ke GoPay (dari bank/e-wallet lain) WAJIB tambah Rp1.000 ya.',
    '3. Pastikan nominal pembayaran sudah sesuai dengan total & S&K yang berlaku.',
    '4. Setelah bayar: kirim bukti SS/foto bayarnya di sini, lalu tunggu Staff konfirmasi.'
].join('\n');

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
            const ticketMessage = messages.find(message =>
                message.author.id === client.user.id &&
                message.embeds.some(embed => embed.fields?.some(field =>
                    (field.name === '📝 Catatan Pembayaran' || field.name === '📝 Syarat & Ketentuan (S&K)') &&
                    field.value.includes('Maksimal pembayaran melalui QRIS')
                ))
            );
            if (!ticketMessage) continue;

            const oldEmbed = ticketMessage.embeds.find(embed => embed.fields?.some(field =>
                (field.name === '📝 Catatan Pembayaran' || field.name === '📝 Syarat & Ketentuan (S&K)') &&
                field.value.includes('Maksimal pembayaran melalui QRIS')
            ));
            const updatedEmbed = EmbedBuilder.from(oldEmbed);
            updatedEmbed.setFields(oldEmbed.fields.map(field => {
                if (field.name !== '📝 Catatan Pembayaran' && field.name !== '📝 Syarat & Ketentuan (S&K)') {
                    return field;
                }
                return { name: PAYMENT_NOTICE_TITLE, value: PAYMENT_NOTICE, inline: false };
            }));

            await ticketMessage.edit({ embeds: [updatedEmbed] });
            updatedCount++;
        } catch (error) {
            logger.warn(`[Ticket Payment Notice] Failed to update ticket ${ticket.ticketId}:`, error);
        }
    }

    logger.info(`[Ticket Payment Notice] Updated payment notes in ${updatedCount} open ticket(s).`);
}

module.exports = {
    PAYMENT_NOTICE_TITLE,
    PAYMENT_NOTICE,
    updateOpenTicketPaymentNotices
};
