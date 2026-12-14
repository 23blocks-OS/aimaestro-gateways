module.exports = {
  apps: [{
    name: 'email-gateway',
    // Memory ceiling of spec 3.14: 256 MB resident, a 192 MB heap
    script: 'src/server.ts',
    interpreter: 'node',
    node_args: '--max-old-space-size=192 --import tsx',
    cwd: __dirname,
    env: {
      NODE_ENV: 'production',
    },
    watch: false,
    max_restarts: 10,
    restart_delay: 5000,
    autorestart: true,
    log_date_format: 'YYYY-MM-DD HH:mm:ss',
  }],
};
