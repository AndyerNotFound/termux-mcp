const { LOG_LEVELS, updateSecurity } = require('./security-config');

const SEVERITY = { off: 0, error: 1, warn: 2, debug: 3 };
const EVENTS = Object.freeze({
  started: 'debug',
  stopped: 'debug',
  request_ok: 'debug',
  access_denied: 'warn',
  invalid_request: 'warn',
  backend_error: 'error',
  configuration_error: 'error',
  shutdown_error: 'error',
});

// Only fixed event identifiers are supported. Never pass a request, exception,
// filepath, subprocess result or authorization value to the logger.
function logEvent(level, event, output = console) {
  if (!Object.hasOwn(EVENTS, event)) return;
  const severity = EVENTS[event];
  if (SEVERITY[level] >= SEVERITY[severity]) {
    output.error(JSON.stringify({ time: new Date().toISOString(), level: severity, event }));
  }
}

async function setLogLevel(root, level) {
  if (!LOG_LEVELS.includes(level)) throw new Error('日志级别必须为 error、warn、debug 或 off');
  await updateSecurity(root, security => { security.logLevel = level; });
}

module.exports = { logEvent, setLogLevel };