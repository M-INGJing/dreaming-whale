'use strict';

/**
 * 她的一天 / 《AI打工实录》只读调试接口（不加页面用）。
 */

const life = require('../../services/life');
const story = require('../../services/story');
const searchStats = require('../../services/searchStats');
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

  // 联网搜索的每日统计（只读：触发/搜索/引用率/费用估算/最近 query）
  router.get('/api/search/stats', (runtime, req, res) => {
    const dir = (runtime.config.paths && runtime.config.paths.dataDir) || '';
    return json(res, 200, { ok: true, stats: searchStats.summary(dir, 7) });
  });

  // 重写当前集的大纲/分镜（新提示词更详细；也方便手动补写）
  router.post('/api/story/rewrite', async (runtime, req, res) => {
    try {
      const ep = story.latestEpisode(runtime.config);
      if (!ep) return json(res, 400, { ok: false, error: '还没有开集' });
      const inputs = await story.collectInputs(runtime);
      const ideaObj = await story.idea(runtime, inputs, { no: ep.no });
      const outlineObj = await story.outline(runtime, inputs, ideaObj);
      const updated = story.advance(runtime.config, ep.no, ep.stage, {
        title: ideaObj.title,
        logline: ideaObj.logline,
        theme: ideaObj.theme,
        outline: outlineObj.outline,
        scenes: outlineObj.scenes,
        continuity: outlineObj.continuity,
      });
      return json(res, 200, { ok: true, episode: updated, block: story.blockFor(runtime.config) });
    } catch (err) {
      runtime.logger.warn('重写大纲失败：' + ((err && err.message) || 'unknown'));
      return json(res, 500, { ok: false, error: '重写失败（模型或文件异常）' });
    }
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
