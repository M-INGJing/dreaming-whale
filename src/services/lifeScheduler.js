'use strict';

/**
 * 她的一天/《AI打工实录》的每日调度。
 *
 * 每 15 分钟看一次（很轻，只读文件 + 必要时调模型）：
 *   - 确保今天有日程（没有就按骨架生成）；
 *   - 把昨天没归档的日程收尾（摘要 + self-card）；
 *   - 按星期几推进《AI打工实录》的创作阶段。
 *
 * 失败只记日志，不影响聊天。
 */

const life = require('./life');
const story = require('./story');

function createLifeScheduler({ runtime, logger } = {}) {
  let timer = null;
  let running = false;

  async function tick() {
    if (running) return;
    running = true;
    try {
      const config = runtime.config || {};
      if (!(config.life && config.life.enabled === false)) {
        try {
          const today = life.ensureDay(config, new Date());
          if (today && today.source === 'skeleton') {
            logger?.info?.(`[life] 今天(${today.date})的日程已生成：${today.theme}`);
          }
        } catch (err) {
          logger?.warn?.('[life] 生成日程失败：' + (err && err.message));
        }
        try {
          const y = new Date();
          y.setDate(y.getDate() - 1);
          const prev = life.loadDay(config, y);
          if (prev && prev.status !== 'closed') {
            const out = life.closeDay(config, y);
            if (out && out.ok) logger?.info?.(`[life] 已归档 ${prev.date}：${out.summary}`);
          }
        } catch (err) {
          logger?.warn?.('[life] 归档昨天失败：' + (err && err.message));
        }
      }
      if (config.story && config.story.enabled !== false) {
        try {
          const out = await story.tick(runtime, new Date());
          if (out && out.changed) logger?.info?.('[story] ' + out.message);
        } catch (err) {
          logger?.warn?.('[story] 推进失败：' + (err && err.message));
        }
      }
    } finally {
      running = false;
    }
  }

  function start() {
    tick().catch(() => {});
    timer = setInterval(() => { tick().catch(() => {}); }, 15 * 60 * 1000);
    if (timer.unref) timer.unref();
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  return { start, stop, tick };
}

module.exports = { createLifeScheduler };
