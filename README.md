# Cluster de Alta Disponibilidade com Armazenamento em Blockchain

Trabalho prático de Sistemas Distribuídos — IFCE Maracanaú.
Registro de propriedade de imóveis em uma blockchain privada simplificada, executada em 6 contêineres Docker.

## Arquitetura

```
Usuário ─► HAProxy (:8080, round robin + health check)
              ├─► web1 (WEB-01) ─┐
              └─► web2 (WEB-02) ─┤  REST/HTTP
                                 ▼
        blockchain1 (coordenador) ◄──► blockchain2 (réplica)
                 └───────────────────► blockchain3 (réplica)
```

| Componente | Qtde | Função |
|---|---|---|
| `haproxy` | 1 | Balanceia as requisições (Round Robin) e faz health check em `/health` |
| `web1`, `web2` | 2 | Aplicação web idêntica, sem estado local; lê tudo da blockchain |
| `blockchain1` | 1 | Coordenador fixo: cria, ordena e replica os blocos |
| `blockchain2`, `blockchain3` | 2 | Réplicas, cada uma com seu volume Docker |

Tecnologias: Node.js 20 (sem dependências externas), HTTP/REST, SHA-256, JSON, HAProxy, Docker Compose.

## Como executar

```bash
docker compose up --build -d
```

- Aplicação: http://localhost:8080
- Painel do HAProxy: http://localhost:8404
- Nós (para demonstração via curl): http://localhost:4001, 4002, 4003

Para parar e apagar os dados: `docker compose down -v`.

## Como funciona

**Bloco:** `index`, `timestamp`, `data`, `previousHash`, `hash`. O hash é SHA-256 sobre uma representação
determinística (chaves ordenadas) de todos os campos, exceto o próprio `hash`. O bloco gênese é fixo e igual em todos os nós.

**Escrita (RD04/RD05):**
1. A aplicação web envia a operação ao coordenador (`POST /blocks`).
2. O coordenador processa as escritas em fila (uma por vez), valida as regras de negócio, cria o bloco e envia a cadeia às réplicas (`POST /replicate`).
3. Cada réplica valida a cadeia recebida e a grava.
4. O bloco só é **confirmado** (gravado no coordenador) se pelo menos 1 réplica confirmar. Caso contrário, retorna `503` e a escrita é bloqueada.

**Consulta:** a aplicação consulta os nós disponíveis. Usa o coordenador quando está íntegro; senão, a réplica íntegra mais atualizada. Sem nenhum nó, a consulta é bloqueada.

**Recuperação (RD06):** ao subir (e a cada 5 s), a réplica pede a cadeia completa ao coordenador, valida e só então substitui a cópia local se ela estiver atrasada.

**Integridade (RF06):** cada nó valida (a) hash × conteúdo, (b) `previousHash` × hash anterior e (c) sequência dos índices. A tela "Verificar integridade" mostra o resultado por nó.

**Tabela de disponibilidade (RD05):**

| Nós disponíveis | Consulta | Escrita |
|---|---|---|
| Coordenador + 2 réplicas | ✔ | ✔ |
| Coordenador + 1 réplica | ✔ | ✔ |
| Só coordenador | ✔ | ✖ |
| Réplicas sem coordenador | ✔ | ✖ |
| Nenhum | ✖ | ✖ |

## Roteiro dos testes (T01–T10)

| ID | Como demonstrar |
|---|---|
| T01 | Cadastrar imóvel na interface → "Carregar blocos" mostra o novo bloco confirmado (3/3 nós) |
| T02 | Transferir o imóvel → "Histórico" mostra proprietário anterior e atual |
| T03 | Botão "Testar balanceamento" (alterna WEB-01 / WEB-02) e/ou `for i in $(seq 6); do curl -s localhost:8080/api/whoami; echo; done` |
| T04 | `docker compose stop web1` → recarregar a página: continua funcionando via WEB-02 (veja também http://localhost:8404). `docker compose start web1` |
| T05 | `docker compose stop blockchain2` → consultas e cadastros continuam. `docker compose start blockchain2` |
| T06 | `docker compose stop blockchain2 blockchain3` → cadastrar retorna "Escrita bloqueada"; consultas continuam |
| T07 | Com `blockchain3` parado, faça cadastros; depois `docker compose start blockchain3` → em até ~5 s `curl localhost:4003/health` mostra o mesmo nº de blocos |
| T08 | `docker compose exec blockchain1 sed -i 's/Maria Silva/Fraudador/' /data/chain.json` → "Verificar integridade" aponta a cadeia como inválida e o bloco adulterado |
| T09 | `docker compose restart` (ou `down` sem `-v` e `up`) → dados continuam |
| T10 | `docker compose stop blockchain1` → listagem funciona (via réplica, com aviso) e cadastro é bloqueado |

Dica para T08: para "consertar" depois, use `docker compose down -v` ou altere o texto de volta com `sed`.

## API

Aplicação web (via `http://localhost:8080`): `GET /api/whoami`, `GET /api/nodes`, `GET /api/imoveis`,
`POST /api/imoveis`, `POST /api/imoveis/:id/transferir`, `GET /api/imoveis/:id/historico`,
`GET /api/blockchain`, `GET /api/validar`.

Nós: `GET /health`, `GET /chain`, `GET /validate`, `POST /blocks` (coordenador), `POST /replicate` (réplicas), `POST /sync`.

## Decisões e limitações (simplificações permitidas no enunciado)

- Coordenador fixo; não há eleição de líder nem consenso completo (Raft/Paxos).
- Replicação por cadeia completa (sem sincronização incremental).
- Se uma réplica gravar um bloco e a confirmação dela se perder, ela pode ficar momentaneamente à frente do coordenador; isso é corrigido na próxima escrita (a cadeia do coordenador a substitui). Por isso as consultas preferem o coordenador.
- Os nós leem o arquivo JSON do disco a cada requisição, para que alterações manuais sejam detectadas imediatamente (T08).
