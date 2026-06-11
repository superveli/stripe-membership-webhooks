/**
 * logger.js — structured JSON logging via Winston
 */

const { createLogger, format, transports } = require('winston');
const path = require('path');
const fs = require('fs');

const logsDir = './logs';
if (!fs.existsSync(logsDir)) fs.mkdirSync(logsDir, { recursive: true });

const logger = createLogger({
  level: process.env.LOG_LEVEL || 'info',
  format: format.combine(
    format.timestamp({ format: 'YYYY-MM-DD HH:mm:ss' }),
    format.errors({ stack: true }),
    format.json()
  ),
  defaultMeta: { service: 'membership-webhooks' },
  transports: [
    // Colorized console for development
    new transports.Console({
      format: format.combine(
        format.colorize(),
        format.printf(({ timestamp, level, message, ...meta }) => {
          const metaStr = Object.keys(meta).length > 1
            ? ' ' + JSON.stringify(meta, null, 0)
            : '';
          return `${timestamp} [${level}] ${message}${metaStr}`;
        })
      )
    }),
    // Persistent log file (rotate manually or add winston-daily-rotate-file)
    new transports.File({
      filename: path.join(logsDir, 'webhook-events.log'),
      maxsize: 5 * 1024 * 1024, // 5 MB
      maxFiles: 5,
    }),
    new transports.File({
      filename: path.join(logsDir, 'errors.log'),
      level: 'error',
    }),
  ],
});

module.exports = logger;
