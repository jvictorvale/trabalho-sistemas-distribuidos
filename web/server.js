// Servidor de aplicação web (sem estado local: tudo vem da blockchain - RD08).
const http = require('http');
const fs = require('fs');
const path = require('path');

const WEB_ID = process.env.WEB_ID || 'WEB-01';
const PORT = parseInt(process.env.PORT || '3000', 10);
const NODES = (process.env.NODES || '').split(',').map(s => s.trim()).filter(Boolean);
const COORDINATOR_URL = process.env.COORDINATOR_URL || NODES[0];
const TIMEOUT_MS = 1500;
const INDEX_HTML = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');

function httpErr(status, message) { const e = new Error(message); e.status = status; return e; }

async function chamar(url, method = 'GET', body, timeout = TIMEOUT_MS) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeout);
  try {
    const r = await fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
    });
    return { ok: r.ok, status: r.status, body: await r.json().catch(() => ({})) };
  } finally { clearTimeout(t); }
}
const nomeDoNo = i => `NODE-0${i + 1}`;

// ------------------------------------------------------------ Consultas à blockchain
// RF08: situação de cada nó.
async function statusDosNos() {
  return Promise.all(NODES.map(async (url, i) => {
    try {
      const r = await chamar(url + '/health');
      if (!r.ok) throw new Error();
      return { id: nomeDoNo(i), url, disponivel: true, papel: r.body.papel, blocos: r.body.blocos };
    } catch (e) {
      return { id: nomeDoNo(i), url, disponivel: false, papel: i === 0 ? 'coordenador' : 'replica', blocos: null };
    }
  }));
}

// Consulta: usa o coordenador se estiver disponível e íntegro; caso contrário,
// a réplica íntegra mais atualizada. Sem nenhum nó, a consulta é bloqueada.
async function lerChain() {
  const respostas = await Promise.all(NODES.map(async (url, i) => {
    try {
      const r = await chamar(url + '/chain');
      return r.ok ? { i, ...r.body } : null;
    } catch (e) { return null; }
  }));
  const ok = respostas.filter(Boolean);
  if (ok.length === 0) throw httpErr(503, 'Nenhum nó da blockchain disponível: consultas bloqueadas');

  const validos = ok.filter(r => r.valid);
  let escolhido, aviso = null;
  if (validos.length > 0) {
    escolhido = validos.find(r => r.i === 0) || validos.sort((a, b) => b.blocos - a.blocos)[0];
    const invalidos = ok.filter(r => !r.valid).map(r => r.nodeId);
    if (invalidos.length) aviso = `Cadeia inválida detectada em: ${invalidos.join(', ')}`;
  } else {
    escolhido = ok.sort((a, b) => b.blocos - a.blocos)[0];
    aviso = 'Nenhum nó disponível possui uma cadeia íntegra';
  }
  const coordenadorOnline = ok.some(r => r.i === 0);
  if (!coordenadorOnline) aviso = (aviso ? aviso + '. ' : '') + 'Coordenador indisponível: exibindo últimos registros confirmados conhecidos pela réplica';
  return { chain: escolhido.chain, fonte: escolhido.nodeId, valida: escolhido.valid, aviso };
}

// Estado derivado da cadeia (imóveis + histórico).
function derivar(chain) {
  const m = new Map();
  for (const b of chain) {
    const d = b.data || {};
    const evento = { bloco: b.index, timestamp: b.timestamp, hash: b.hash };
    if (d.operacao === 'CADASTRO') {
      m.set(d.imovelId, {
        imovelId: d.imovelId, endereco: d.endereco, proprietarioAtual: d.proprietario,
        historico: [{ ...evento, operacao: 'CADASTRO', proprietario: d.proprietario }],
      });
    } else if (d.operacao === 'TRANSFERENCIA' && m.has(d.imovelId)) {
      const im = m.get(d.imovelId);
      im.proprietarioAtual = d.para;
      im.historico.push({ ...evento, operacao: 'TRANSFERENCIA', de: d.de, proprietario: d.para });
    }
  }
  return m;
}

// Escritas: sempre encaminhadas ao coordenador.
async function escrever(payload) {
  let r;
  try { r = await chamar(COORDINATOR_URL + '/blocks', 'POST', payload, 6000); }
  catch (e) { throw httpErr(503, 'Escrita bloqueada: coordenador indisponível'); }
  if (!r.ok) throw httpErr(r.status, r.body.erro || 'Falha ao gravar o bloco');
  return r.body;
}

// ------------------------------------------------------------ HTTP
function enviar(res, status, obj) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Served-By': WEB_ID,
  });
  res.end(JSON.stringify({ servidor: WEB_ID, ...obj }));
}
function lerCorpo(req) {
  return new Promise((resolve, reject) => {
    const parts = [];
    req.on('data', c => parts.push(c));
    req.on('end', () => { try { resolve(parts.length ? JSON.parse(Buffer.concat(parts).toString()) : {}); } catch (e) { reject(httpErr(400, 'JSON inválido')); } });
    req.on('error', reject);
  });
}

http.createServer(async (req, res) => {
  try {
    const { pathname } = new URL(req.url, 'http://localhost');
    let m;

    if (req.method === 'GET' && pathname === '/health') return enviar(res, 200, { status: 'ok' });

    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Served-By': WEB_ID });
      return res.end(INDEX_HTML.replace(/__WEB_ID__/g, WEB_ID));
    }
    if (req.method === 'GET' && pathname === '/api/whoami') return enviar(res, 200, {});
    if (req.method === 'GET' && pathname === '/api/nodes') return enviar(res, 200, { nos: await statusDosNos() });

    if (req.method === 'GET' && pathname === '/api/imoveis') {
      const { chain, fonte, aviso } = await lerChain();
      return enviar(res, 200, { fonte, aviso, imoveis: [...derivar(chain).values()].map(({ historico, ...i }) => i) });
    }
    if (req.method === 'POST' && pathname === '/api/imoveis') {
      const b = await lerCorpo(req);
      const r = await escrever({ operacao: 'CADASTRO', endereco: b.endereco, proprietario: b.proprietario, imovelId: b.imovelId });
      return enviar(res, 201, r);
    }
    if (req.method === 'POST' && (m = pathname.match(/^\/api\/imoveis\/([^/]+)\/transferir$/))) {
      const b = await lerCorpo(req);
      const r = await escrever({ operacao: 'TRANSFERENCIA', imovelId: decodeURIComponent(m[1]), novoProprietario: b.novoProprietario });
      return enviar(res, 201, r);
    }
    if (req.method === 'GET' && (m = pathname.match(/^\/api\/imoveis\/([^/]+)\/historico$/))) {
      const { chain, fonte, aviso } = await lerChain();
      const im = derivar(chain).get(decodeURIComponent(m[1]));
      if (!im) throw httpErr(404, 'Imóvel não encontrado');
      return enviar(res, 200, { fonte, aviso, imovel: im });
    }
    if (req.method === 'GET' && pathname === '/api/blockchain') {
      const { chain, fonte, valida, aviso } = await lerChain();
      return enviar(res, 200, { fonte, valida, aviso, blocos: chain });
    }
    if (req.method === 'GET' && pathname === '/api/validar') {
      const nos = await Promise.all(NODES.map(async (url, i) => {
        try {
          const r = await chamar(url + '/validate');
          return { id: nomeDoNo(i), disponivel: true, valida: r.body.valid, erro: r.body.error, blocos: r.body.blocos };
        } catch (e) { return { id: nomeDoNo(i), disponivel: false }; }
      }));
      const disp = nos.filter(n => n.disponivel);
      if (disp.length === 0) throw httpErr(503, 'Nenhum nó disponível para verificar');
      return enviar(res, 200, { valida: disp.every(n => n.valida), nos });
    }
    throw httpErr(404, 'Rota não encontrada');
  } catch (e) {
    enviar(res, e.status || 500, { erro: e.message });
  }
}).listen(PORT, () => console.log(`[${WEB_ID}] Ouvindo na porta ${PORT}`));
