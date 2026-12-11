// Compatibility entrypoint: use the same authenticated, per-session server.
const { launch } = require('./src/http');

if (require.main === module) {
  launch({ defaultPort: 3001 }).catch(error => { console.error(error.message); process.exitCode = 1; });
}

module.exports = { launch };
