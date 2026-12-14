// services/CronRegistry.js
//
// Every scheduled job goes through here, so the Admin Panel can list them and
// change when they run:
//   config/cronJobs.json  { "<id>": { "schedule": "0 3 * * *", "enabled": true } }
//                         written by the panel, read as the bot starts
//   data/cronStatus.json  what is scheduled and when each last ran
// All times are UTC.

const fs = require('fs');
const path = require('path');
const cron = require('node-cron');
const logger = require('../utils/logger');

const OVERRIDES_PATH = path.join(__dirname, '../config/cronJobs.json');
const STATUS_PATH = path.join(__dirname, '../data/cronStatus.json');

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') logger.warn(`[CRON] Could not read ${file}: ${err.message}`);
    return {};
  }
}

const jobs = [];
const lastRuns = readJson(STATUS_PATH).lastRuns || {};

function saveStatus() {
  try {
    fs.mkdirSync(path.dirname(STATUS_PATH), { recursive: true });
    fs.writeFileSync(STATUS_PATH, JSON.stringify({ jobs, lastRuns }, null, 2));
  } catch (err) {
    logger.warn(`[CRON] Could not save job status: ${err.message}`);
  }
}

/**
 * @param {{id:string, label:string, description:string, schedule:string}} job
 * @param {Function} task
 */
function register({ id, label, description, schedule }, task) {
  const override = readJson(OVERRIDES_PATH)[id] || {};
  let use = schedule;
  if (override.schedule) {
    if (cron.validate(override.schedule)) use = override.schedule;
    else logger.warn(`[CRON] "${override.schedule}" isn't a valid schedule for ${id}; using ${schedule}`);
  }
  const enabled = override.enabled !== false;

  jobs.push({ id, label, description, defaultSchedule: schedule, schedule: use, enabled });
  saveStatus();

  if (!enabled) {
    logger.info(`[CRON] ${label} is switched off`);
    return;
  }

  cron.schedule(use, async () => {
    lastRuns[id] = Date.now();
    saveStatus();
    try {
      await task();
    } catch (err) {
      logger.error(`[CRON] ${label} failed: ${err.stack || err.message}`);
    }
  }, { timezone: 'Etc/UTC' });
  logger.info(`[CRON] ${label} scheduled (${use} UTC)`);
}

module.exports = { register };
