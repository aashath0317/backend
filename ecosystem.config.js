module.exports = {
    apps: [{
        name: "fydblock-backend",
        script: "server.js",
        watch: false, // Disabled watch in production to avoid restart on file uploads
        ignore_watch: ["logs", "node_modules", "public", "public/uploads"],
        env: {
            NODE_ENV: "development",
        },
        env_production: {
            NODE_ENV: "production",
        }
    }]
};
