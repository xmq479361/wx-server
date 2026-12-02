const http = require('http');

const PORT = Number(process.env.MOCK_UPSTREAM_PORT || 19000);

const server = http.createServer((req, res) => {
  if (req.method !== 'POST') {
    res.writeHead(404);
    res.end();
    return;
  }

  let body = '';
  req.on('data', (c) => {
    body += c;
  });
  req.on('end', () => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    const chunks = ['你', '好', '世界'];
    let i = 0;
    const timer = setInterval(() => {
      if (i >= chunks.length) {
        clearInterval(timer);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      const payload = JSON.stringify({
        choices: [{ delta: { content: chunks[i] } }],
      });
      res.write(`data: ${payload}\n\n`);
      i += 1;
    }, 30);
  });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(JSON.stringify({ event: 'mock_upstream_listen', port: PORT }));
});
