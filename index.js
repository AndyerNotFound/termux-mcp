const { launch } = require('./src/http');

if (require.main === module) {
  launch().catch(error => { console.error(error.message); process.exitCode = 1; });
}

module.exports = { launch };
