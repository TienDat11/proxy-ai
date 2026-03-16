/**
 * Health Route — /healthz
 */
const express = require('express');
const config = require('../config');
const { getHealthStatus } = require('../core/fallback');

const router = express.Router();

router.get('/healthz', (req, res) => {
  const providers = config.getAllProviders();
  const modelHealth = getHealthStatus();

  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    version: require('../../package.json').version,
    providers: providers.map(p => ({
      name: p.name,
      priority: p.priority,
      configured: !!p.baseUrl,
    })),
    modelHealth: Object.keys(modelHealth).length > 0 ? modelHealth : 'all_healthy',
  });
});

module.exports = router;
