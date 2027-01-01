if (process.env.NODE_ENV !== 'production') {
  require('dotenv').config({ quiet: true, override: false });
}

const uri = process.env.MONGO_URI;

if (!uri || !uri.trim()) {
  console.error('[CONFIG] Missing required environment variable: MONGO_URI.');
  process.exit(1);
}

const mongoose = require('mongoose');

mongoose.connect(uri).then(async () => {
  const db = mongoose.connection.db;
  const result = await db.collection('storesettings').updateOne({}, { $unset: { status: '' } });
  console.log('Removed orphaned status field:', JSON.stringify(result));
  const doc = await db.collection('storesettings').findOne({});
  console.log('Updated document:', JSON.stringify(doc, null, 2));
  process.exit(0);
}).catch(e => {
  console.error(`[ERROR] MongoDB operation failed (${e.name}). Check MONGO_URI and database access.`);
  process.exit(1);
});
