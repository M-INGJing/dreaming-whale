'use strict';

/**
 * 她的一天 / 《AI打工实录》只读调试接口（不加页面用）。
 */

const life = require('../../services/life');
const story = require('../../services/story');
const { json } = require('../util');

module.exports = function register(router) {
  router.get('/api/life/today', (runtime, req, res) => {
    const now = new Date();
    const day = life.ensureDay(runtime.config, now);
    return json(res, 200, {
      ok: true,
      day,
      current: life.currentBlock(day, now),
      block: life.blockFor(runtime.config, now),
      recent: life.recentBlock(runtime.config),
    });
  });

  router.post('/api/story/start', async (runtime, req, res) => {
    const episode = await story.startEpisode(runtime);
    return json(res, 200, { ok: true, episode, block: story.blockFor(runtime.config) });
  });

  router.get('/api/story/today', (runtime, req, res) => {
    return json(res, 200, {
      ok: true,
      bible: story.ensureBible(runtime.config),
      episode: story.latestEpisode(runtime.config),
      continuity: story.readContinuity(runtime.config, 3),
      block: story.blockFor(runtime.config),
    });
  });
};
