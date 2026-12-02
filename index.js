const path = require('path');
const express = require('express');
const cors = require('cors');
const morgan = require('morgan');
const { init: initDB, Counter } = require('./db');
const { postChat } = require('./routes/chat');
const { getServiceInfo } = require('./lib/service-info');

const logger = morgan('tiny');

const app = express();
app.use(express.urlencoded({ extended: false }));
app.use(express.json({ limit: '1mb' }));
app.use(cors());
app.use(logger);

// 首页（模板）
app.get('/', async (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.get('/v1/info', (_req, res) => {
  res.status(200).json(getServiceInfo());
});

app.post('/v1/chat', postChat);

// 更新计数（模板连通性探针）
app.post('/api/count', async (req, res) => {
  const { action } = req.body || {};
  if (action === 'inc') {
    await Counter.create();
  } else if (action === 'clear') {
    await Counter.destroy({
      truncate: true,
    });
  }
  res.send({
    code: 0,
    data: await Counter.count(),
  });
});

// 获取计数
app.get('/api/count', async (req, res) => {
  const result = await Counter.count();
  res.send({
    code: 0,
    data: result,
  });
});

// 小程序调用，获取微信 Open ID（模板保留）
app.get('/api/wx_openid', async (req, res) => {
  if (req.headers['x-wx-source']) {
    res.send(req.headers['x-wx-openid']);
  } else {
    res.status(400).send('missing x-wx-source');
  }
});

const port = Number(process.env.PORT) || 80;

async function bootstrap() {
  try {
    await initDB();
  } catch (err) {
    console.error(
      JSON.stringify({
        event: 'db_init_failed',
        message: err && err.message,
      })
    );
    // Chat APIs do not require MySQL; continue so /v1/chat still works.
  }
  app.listen(port, '0.0.0.0', () => {
    console.log(
      JSON.stringify({ event: 'server_listen', port, service: 'express-vcpq' })
    );
  });
}

bootstrap();

module.exports = app;
