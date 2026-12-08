// Nó da blockchain privada simplificada (sem dependências externas).
// Papéis: coordenador (cria/ordena blocos) ou réplica (recebe e serve blocos).
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const NODE_ID = process.env.NODE_ID || 'NODE-01';
const IS_COORDINATOR = process.env.IS_COORDINATOR === 'true';
const PORT = parseInt(process.env.PORT || '4000', 10);
const PEERS = (process.env.PEERS || '').split(',').map(s => s.trim()).filter(Boolean);
const COORDINATOR_URL = process.env.COORDINATOR_URL || '';
const DATA_DIR = process.env.DATA_DIR || '/data';
const DATA_FILE = path.join(DATA_DIR, 'chain.json');
const SYNC_INTERVAL_MS = 5000;
const HTTP_TIMEOUT_MS = 2000;

// ---------------------------------------------------------------- Blocos / hash
// Representação determinística: chaves de objetos sempre ordenadas.
function canonical(v) {
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  if (v && typeof v === 'object') {
    return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
  }
  return JSON.stringify(v);
}

function calcHash(b) {
  const conteudo = canonical({ index: b.index, timestamp: b.timestamp, data: b.data, previousHash: b.previousHash });
  return crypto.createHash('sha256').update(conteudo).digest('hex');
}

// Bloco gênese fixo: idêntico em todos os nós.
function genesis() {
  const b = {
    index: 0,
    timestamp: '2026-01-01T00:00:00.000Z',
    data: { operacao: 'GENESIS', mensagem: 'Bloco gênese' },
    previousHash: '0',
  };
  b.hash = calcHash(b);
  return b;
}

// RF06 / 5.5: valida hash do conteúdo, encadeamento e sequência.
function validateChain(chain) {
  if (!Array.isArray(chain) || chain.length === 0) {
    return { valid: false, error: 'Cadeia vazia ou ausente', invalidIndex: null };
  }
  const g = genesis();
  if (chain[0].hash !== g.hash || chain[0].index !== 0) {
    return { valid: false, error: 'Bloco gênese diferente do esperado', invalidIndex: 0 };
  }
  for (let i = 0; i < chain.length; i++) {
    const b = chain[i];
    if (b.index !== i) return { valid: false, error: `Sequência incorreta no bloco ${i}`, invalidIndex: i };
    if (calcHash(b) !== b.hash) return { valid: false, error: `Hash do bloco ${i} não corresponde ao seu conteúdo`, invalidIndex: i };
    if (i > 0 && b.previousHash !== chain[i - 1].hash) {
      return { valid: false, error: `previousHash do bloco ${i} não corresponde ao hash do bloco ${i - 1}`, invalidIndex: i };
    }
  }
  return { valid: true, error: null, invalidIndex: null };
}

// ---------------------------------------------------------------- Armazenamento
// Sempre lê do disco: alterações manuais no arquivo são vistas imediatamente (T08).
function loadChain() {
  try { return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')).chain || []; }
  catch (e) { return []; }
}
function saveChain(chain) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = DATA_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({ chain }, null, 2));
  fs.renameSync(tmp, DATA_FILE);
}
function initStorage() {
  if (!fs.existsSync(DATA_FILE)) {
    saveChain([genesis()]);
    log('Arquivo de dados criado com o bloco gênese');
  }
}

// ---------------------------------------------------------------- Utilitários
function log(...a) { console.log(`[${NODE_ID}]`, ...a); }
function httpErr(status, message) { const e = new Error(message); e.status = status; return e; }

async function httpJson(url, method = 'GET', body) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), HTTP_TIMEOUT_MS);
  try {
    const r = await fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
    });
    const json = await r.json().catch(() => ({}));
    return { ok: r.ok, status: r.status, body: json };
  } finally { clearTimeout(t); }
}

// Fila: o coordenador processa as escritas uma a uma (RD04).
let fila = Promise.resolve();
function serializar(fn) {
  const run = fila.then(fn);
  fila = run.catch(() => {});
  return run;
}

// ---------------------------------------------------------------- Regras de negócio (coordenador)
function imoveisDe(chain) {
  const m = new Map();
  for (const b of chain) {
    const d = b.data || {};
    if (d.operacao === 'CADASTRO') m.set(d.imovelId, { imovelId: d.imovelId, proprietario: d.proprietario });
    else if (d.operacao === 'TRANSFERENCIA' && m.has(d.imovelId)) m.get(d.imovelId).proprietario = d.para;
  }
  return m;
}
const texto = v => typeof v === 'string' ? v.trim() : '';

function montarDados(chain, input) {
  const imoveis = imoveisDe(chain);
  const agora = new Date().toISOString();
  if (input.operacao === 'CADASTRO') {
    const endereco = texto(input.endereco), proprietario = texto(input.proprietario);
    if (!endereco || !proprietario) throw httpErr(400, 'Endereço e proprietário são obrigatórios');
    let id = texto(input.imovelId);
    if (id) {
      if (imoveis.has(id)) throw httpErr(409, `Já existe um imóvel com o identificador ${id}`);
    } else {
      let n = imoveis.size + 1;
      do { id = 'IMV' + String(n++).padStart(3, '0'); } while (imoveis.has(id));
    }
    return { operacao: 'CADASTRO', imovelId: id, endereco, proprietario, dataRegistro: agora };
  }
  if (input.operacao === 'TRANSFERENCIA') {
    const id = texto(input.imovelId), novo = texto(input.novoProprietario);
    if (!id || !novo) throw httpErr(400, 'Imóvel e novo proprietário são obrigatórios');
    const im = imoveis.get(id);
    if (!im) throw httpErr(404, `Imóvel ${id} não encontrado`);
    if (im.proprietario.toLowerCase() === novo.toLowerCase()) throw httpErr(400, 'O novo proprietário deve ser diferente do atual');
    return { operacao: 'TRANSFERENCIA', imovelId: id, de: im.proprietario, para: novo, dataRegistro: agora };
  }
  throw httpErr(400, 'Operação inválida (use CADASTRO ou TRANSFERENCIA)');
}

// RD04 + RD05: cria o bloco, replica a cadeia e só confirma com coordenador + >=1 réplica.
function anexarBloco(input) {
  return serializar(async () => {
    const chain = loadChain();
    const v = validateChain(chain);
    if (!v.valid) throw httpErr(409, 'Cadeia local do coordenador inválida: ' + v.error);

    const dados = montarDados(chain, input);
    const ultimo = chain[chain.length - 1];
    const bloco = { index: ultimo.index + 1, timestamp: new Date().toISOString(), data: dados, previousHash: ultimo.hash };
    bloco.hash = calcHash(bloco);
    const novaCadeia = [...chain, bloco];

    const replicas = await Promise.all(PEERS.map(async url => {
      try {
        const r = await httpJson(url + '/replicate', 'POST', { chain: novaCadeia });
        return { url, ok: r.ok };
      } catch (e) { return { url, ok: false }; }
    }));
    const acks = replicas.filter(r => r.ok).length;
    if (acks < 1) {
      throw httpErr(503, 'Escrita bloqueada: o bloco não obteve confirmação por maioria (nenhuma réplica disponível)');
    }
    saveChain(novaCadeia); // só persiste (confirma) depois da maioria
    log(`Bloco ${bloco.index} confirmado (${1 + acks}/3 nós)`);
    return { bloco, confirmacoes: 1 + acks, replicas };
  });
}

// ---------------------------------------------------------------- Sincronização (réplicas)
// RD06: busca a cadeia completa do coordenador, valida e só então substitui a cópia local.
async function sincronizar(forcar) {
  if (IS_COORDINATOR || !COORDINATOR_URL) return { sincronizado: false, motivo: 'Este nó não é réplica' };
  const r = await httpJson(COORDINATOR_URL + '/chain');
  if (!r.ok) throw httpErr(502, 'Coordenador indisponível');
  const remota = r.body.chain;
  const v = validateChain(remota);
  if (!v.valid) return { sincronizado: false, motivo: 'Cadeia do coordenador inválida: ' + v.error };
  const local = loadChain();
  if (forcar || remota.length > local.length) {
    saveChain(remota);
    log(`Cadeia sincronizada com o coordenador (${local.length} -> ${remota.length} blocos)`);
    return { sincronizado: true, blocos: remota.length };
  }
  return { sincronizado: false, motivo: 'Já está atualizado' };
}

// ---------------------------------------------------------------- HTTP
function enviar(res, status, obj) {
  const s = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(s);
}
function lerCorpo(req) {
  return new Promise((resolve, reject) => {
    const parts = []; let size = 0;
    req.on('data', c => { size += c.length; if (size > 5e6) { reject(httpErr(413, 'Corpo muito grande')); req.destroy(); } else parts.push(c); });
    req.on('end', () => { try { resolve(parts.length ? JSON.parse(Buffer.concat(parts).toString()) : {}); } catch (e) { reject(httpErr(400, 'JSON inválido')); } });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const { pathname } = new URL(req.url, 'http://localhost');
    const papel = IS_COORDINATOR ? 'coordenador' : 'replica';

    if (req.method === 'GET' && pathname === '/health') {
      return enviar(res, 200, { nodeId: NODE_ID, papel, status: 'ok', blocos: loadChain().length });
    }
    if (req.method === 'GET' && pathname === '/chain') {
      const chain = loadChain();
      const v = validateChain(chain);
      return enviar(res, 200, { nodeId: NODE_ID, papel, blocos: chain.length, valid: v.valid, error: v.error, chain });
    }
    if (req.method === 'GET' && pathname === '/validate') {
      const chain = loadChain();
      return enviar(res, 200, { nodeId: NODE_ID, papel, blocos: chain.length, ...validateChain(chain) });
    }
    if (req.method === 'POST' && pathname === '/blocks') {
      if (!IS_COORDINATOR) throw httpErr(403, 'Apenas o coordenador aceita escritas');
      const input = await lerCorpo(req);
      return enviar(res, 201, await anexarBloco(input));
    }
    if (req.method === 'POST' && pathname === '/replicate') {
      if (IS_COORDINATOR) throw httpErr(403, 'O coordenador não recebe replicação');
      const { chain } = await lerCorpo(req);
      const v = validateChain(chain);
      if (!v.valid) throw httpErr(400, 'Cadeia recebida inválida: ' + v.error);
      if (chain.length < loadChain().length) throw httpErr(409, 'Cadeia recebida é mais curta que a local');
      saveChain(chain);
      log(`Replicação recebida: ${chain.length} blocos`);
      return enviar(res, 200, { nodeId: NODE_ID, blocos: chain.length });
    }
    if (req.method === 'POST' && pathname === '/sync') {
      return enviar(res, 200, await sincronizar(true));
    }
    throw httpErr(404, 'Rota não encontrada');
  } catch (e) {
    enviar(res, e.status || 500, { erro: e.message });
  }
});

initStorage();
server.listen(PORT, () => {
  log(`Ouvindo na porta ${PORT} como ${IS_COORDINATOR ? 'COORDENADOR' : 'RÉPLICA'}`);
  if (!IS_COORDINATOR) {
    const tentar = () => sincronizar(false).catch(() => {});
    tentar();                                  // ao subir (recuperação do nó)
    setInterval(tentar, SYNC_INTERVAL_MS);     // e periodicamente, se ficar atrasado
  }
});
