const mongoose = require('mongoose');

const TicketSchema = new mongoose.Schema({
    ticketId: { type: String, required: true, unique: true }, // Channel ID
    ownerId: { type: String, required: true },
    productId: { type: mongoose.Schema.Types.ObjectId, ref: 'Product', default: null },
    productName: { type: String, default: '' },
    orderId: { type: String, default: null }, // Associated Order ID (LB-XXXXXX)
    status: { type: String, enum: ['open', 'closed'], default: 'open' },
    closeOutcome: { type: String, enum: ['success', 'cancelled'], default: null },
    createdAt: { type: Date, default: Date.now },
    closedAt: { type: Date, default: null },
    scheduledArchiveAt: { type: Date, default: null },
    archiveAttempts: { type: Number, default: 0 },
    reopenedAt: { type: Date, default: null },
    originalParentId: { type: String, default: null },
    archivedAt: { type: Date, default: null },
    archiveLogChannelId: { type: String, default: null },
    archiveLogMessageId: { type: String, default: null },
    sourceTicketId: { type: String, default: null },
    reopenedTicketId: { type: String, default: null }
});

TicketSchema.index({ ownerId: 1, productName: 1, status: 1 });

module.exports = mongoose.model('Ticket', TicketSchema);
