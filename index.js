if (process.env.NODE_ENV !== 'production') {
    require('dotenv').config({ quiet: true, override: false });
}

const requiredEnv = ['TOKEN', 'CLIENT_ID', 'MONGO_URI'];
const missingEnv = requiredEnv.filter(name => !process.env[name] || !process.env[name].trim());

if (missingEnv.length > 0) {
    console.error(`[CONFIG] Missing required environment variable(s): ${missingEnv.join(', ')}. Configure them in HOKAS Manage or your local environment.`);
    process.exit(1);
}

const { Client, Events, GatewayIntentBits } = require('discord.js');
const mongoose = require('mongoose');

const client = new Client({
    intents: [GatewayIntentBits.Guilds]
});

mongoose.connect(process.env.MONGO_URI)
    .then(() => {
        console.log('✅ MongoDB Connected');
    })
    .catch(err => {
        console.error(`❌ MongoDB connection failed (${err.name}). Check MONGO_URI, network access, and database credentials.`);
    });

client.once(Events.ClientReady, () => {
    console.log(`🤖 Login sebagai ${client.user.tag}`);
});

client.login(process.env.TOKEN);