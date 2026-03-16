/**
 * Structured JSON Logger
 * Outputs structured JSON to console + file for easy debugging and maintenance.
 *
 * Log levels: DEBUG, INFO, WARN, ERROR
 * Pure JS — no native dependencies (unlike 9router's better-sqlite3).
 */

const fs = require('fs');
const path = require('path');

const LEVELS = { DEBUG: 0, INFO: 1, WARN: 2, ERROR: 3 };
const LEVEL_NAMES = Object.keys(LEVELS);

let currentLevel = LEVELS.INFO;
let logFile = null;
let logDir = null;

/**
 * Initialize logger with config.
 * @param {object} options
 * @param {string} [options.level='INFO'] - Log level
 * @param {string} [options.file] - Log file path
 * @param {boolean} [options.console=true] - Log to console
 */
function init(options = {}) {
  const level = (options.level || 'INFO').toUpperCase();
  currentLevel = LEVELS[level] ?? LEVELS.INFO;

  if (options.file) {
    logDir = path.dirname(options.file);
    try {
      fs.mkdirSync(logDir, { recursive: true });
      logFile = options.file;
    } catch (e) {
      console.error(`[LOGGER] Cannot create log dir ${logDir}: ${e.message}`);
    }
  }
}

/**
 * Write a log entry.
 * @param {string} level - Log level name
 * @param {object} data - Log data
 */
function log(level, data) {
  const levelNum = LEVELS[level];
  if (levelNum === undefined || levelNum < currentLevel) return;

  const entry = {
    ts: new Date().toISOString(),
    level,
    ...data,
  };

  const line = JSON.stringify(entry);

  // Console output with color
  if (level === 'ERROR') {
    console.error(`\x1b[31m${line}\x1b[0m`);
  } else if (level === 'WARN') {
    console.warn(`\x1b[33m${line}\x1b[0m`);
  } else if (level === 'DEBUG') {
    console.log(`\x1b[90m${line}\x1b[0m`);
  } else {
    console.log(line);
  }

  // File output
  if (logFile) {
    try {
      fs.appendFileSync(logFile, line + '\n');
    } catch (e) {
      // Silently fail file writes — don't crash the proxy
    }
  }
}

module.exports = {
  init,
  debug: (data) => log('DEBUG', data),
  info: (data) => log('INFO', data),
  warn: (data) => log('WARN', data),
  error: (data) => log('ERROR', data),
  log,
};
