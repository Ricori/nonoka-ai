const path = require('path');

module.exports = {
  apps: [
    {
      name: 'nonoka-ai',
      script: path.join(__dirname, 'src/index.ts'),
      interpreter: 'node',
      interpreter_args: '--import tsx',
      cwd: __dirname,

      // 进程守护
      autorestart: true,
      max_restarts: 10,
      min_uptime: '10s',          // 启动后存活不到 10s 视为启动失败
      restart_delay: 3000,        // 崩溃后等 3s 再拉起
      watch: false,               // 不监听文件变动自动重启

      env: {
        NODE_ENV: 'production',
      },

      // 日志
      out_file: path.join(__dirname, 'logs/out.log'),
      error_file: path.join(__dirname, 'logs/error.log'),
      merge_logs: true,
      log_date_format: 'YYYY-MM-DD HH:mm:ss',

      env: {
        ADMIN_HOST: '0.0.0.0',
        ADMIN_PORT: 9616,
        ADMIN_TOKEN: 'admintoken',
      },
    },
    {
      // 日志网页服务：tail 上面的日志文件，用浏览器实时查看
      name: 'nonoka-ai-log',
      script: path.join(__dirname, 'scripts/log-server.ts'),
      interpreter: 'node',
      interpreter_args: '--import tsx',
      cwd: __dirname,
      autorestart: true,
      env: {
        LOG_HOST: '0.0.0.0',
        LOG_PORT: 9615,
        LOG_TOKEN: 'logtoken',
        // 第二个机器人路径（默认同级 ../nonoka-assistant-bot，路径不同时取消注释修改）
        // ASSISTANT_ROOT: path.resolve(__dirname, '../nonoka-assistant-bot'),
      },
    },
  ],
};
