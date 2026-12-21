# Sincronizador de estoque Bling → Nuvemshop

Serviço em Node.js + TypeScript que mantém o estoque da loja Nuvemshop igual ao do ERP Bling (API v3), em tempo real, via webhooks.

O foco não é só "funcionar no teste", e sim **continuar funcionando em produção**, quando as APIs ficam instáveis, os webhooks chegam repetidos ou fora de ordem e o servidor reinicia no meio do processo.

![Demonstração: saída de estoque no Bling atualiza a Nuvemshop sozinha](docs/demo.gif)

**Validado nas APIs reais** (dez/2026): conta Bling e loja demo da Nuvemshop, com webhook de estoque entregue pelo Bling através de um túnel. Uma saída de estoque lançada no Bling atualizou o produto correspondente na Nuvemshop em poucos segundos.

## Rodando a demonstração (sem credenciais)

```bash
npm install
npm run demo
```

A demo sobe o servidor com APIs simuladas e dispara webhooks reais (HTTP + assinatura HMAC) em 7 cenários:

| Cenário | O que acontece |
| --- | --- |
| Webhook normal | Estoque atualizado na Nuvemshop |
| Bling reenvia o mesmo evento | Ignorado (anti-duplicação por `eventId`) |
| Rajada de 5 webhooks do mesmo produto | Vira **uma** sincronização (coalescência) |
| Webhook com assinatura falsa | Rejeitado com 401 |
| API do Bling fora do ar por alguns instantes | Nova tentativa com backoff exponencial até dar certo |
| Produto inexistente | Falha definitiva registrada, sem insistir à toa |
| Produto que não é vendido online | Ignorado com aviso no log |

## Como funciona

```
Bling ──webhook──▶ POST /webhooks/bling ──▶ fila (SQLite) ──▶ worker ──▶ API Bling (saldo atual)
                   valida HMAC                                         └──▶ API Nuvemshop (atualiza variante)
                   registra eventId
                   responde 202 em ms
```

Decisões que fazem diferença em produção:

- **Responde rápido, processa depois.** A rota só valida e enfileira. Se esperasse a Nuvemshop responder, qualquer lentidão viraria timeout e o Bling reenviaria o evento.
- **Consulta o saldo atual no Bling na hora de processar**, em vez de confiar no valor do webhook. Webhooks fora de ordem ou acumulados sempre terminam no estoque correto.
- **Fila durável.** Se o processo cair, os jobs continuam ao subir de novo (`recoverStuck`).
- **Erro temporário x permanente.** 429, 5xx e falha de rede são retentados com backoff exponencial e jitter (respeitando `Retry-After`). 400 e 404 vão direto para falhas definitivas, visíveis em `/admin/jobs?status=dead` e reprocessáveis com um clique.
- **Registro do evento e enfileiramento na mesma transação.** Nunca fica um evento marcado como recebido sem job correspondente.
- **OAuth do Bling com renovação automática.** O refresh token muda a cada renovação e é salvo no banco; um restart não derruba a integração.
- **Limite de requisições** respeitado no cliente do Bling, para não tomar 429.
- **Logs estruturados em JSON**, com `eventId`, `jobId`, SKU, tentativa e duração, prontos para Datadog, Loki ou `jq`.

## Rotas

| Método | Rota | Descrição |
| --- | --- | --- |
| POST | `/webhooks/bling` | Recebe webhooks do Bling (exige header `X-Bling-Signature-256`) |
| GET | `/health` | Status e contagem de jobs por situação |
| GET | `/admin/jobs?status=dead` | Lista jobs (pending, running, done, dead) |
| POST | `/admin/jobs/:id/retry` | Reprocessa um job que falhou definitivamente |
| POST | `/admin/resync/:productId` | Força a ressincronização de um produto |

As rotas `/admin` exigem `Authorization: Bearer <ADMIN_TOKEN>` quando `ADMIN_TOKEN` está definido (obrigatório em produção).

## Rodando o servidor

```bash
cp .env.example .env        # MODE=demo funciona sem credenciais
npm run dev                 # desenvolvimento, com reload
npm run build && npm start  # produção
```

Testando em modo demo com curl:

```bash
BODY='{"eventId":"teste-1","event":"stock.updated","data":{"produto":{"id":1001}}}'
SIG=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac demo-secret | cut -d' ' -f2)
curl -X POST localhost:3000/webhooks/bling \
  -H 'Content-Type: application/json' -H "X-Bling-Signature-256: sha256=$SIG" -d "$BODY"
curl localhost:3000/health
```

Para produção, use `MODE=live` e preencha as credenciais do app do Bling e da Nuvemshop no `.env`. O serviço não sobe se faltar alguma.

### Preparando uma loja de teste da Nuvemshop

1. No portal de parceiros, crie uma loja demo e um aplicativo com a permissão **Write products**.
2. Instale o app na loja demo. O código de autorização expira em minutos. Para trocá-lo pelo token, use o curl que o portal mostra ou:
   ```bash
   NUVEMSHOP_CLIENT_ID=... NUVEMSHOP_CLIENT_SECRET=... npx tsx scripts/nuvemshop-token.ts <code>
   ```
3. Coloque `NUVEMSHOP_STORE_ID` (o `user_id` da resposta), `NUVEMSHOP_ACCESS_TOKEN` e `NUVEMSHOP_USER_AGENT` no `.env` e cadastre os produtos de teste:
   ```bash
   node --env-file=.env --import tsx scripts/seed-nuvemshop.ts
   ```
   O script é idempotente: se o SKU já existir, ele pula. Os mesmos SKUs (`RZ-CAM-PRETA-M`, `RZ-CANECA-300`, `RZ-BONE-AZUL`) precisam existir no Bling para o webhook casar os produtos.

### Preparando o Bling

1. Em **Cadastro de aplicativos**, crie um app privado com os escopos Produtos, Controle de Estoque e Depósitos de Estoque. Copie o Client ID e o Client Secret para `BLING_CLIENT_ID` e `BLING_CLIENT_SECRET`. O Bling assina os webhooks com o Client Secret, então use o mesmo valor em `BLING_WEBHOOK_SECRET`.
2. Gere o refresh token inicial. O code expira em cerca de 1 minuto:
   ```bash
   node --env-file=.env --import tsx scripts/bling-token.ts          # mostra o link de autorização
   node --env-file=.env --import tsx scripts/bling-token.ts "<url>"  # cole a URL de retorno inteira
   ```
3. Exponha o servidor local com um túnel (por exemplo `cloudflared tunnel --url http://localhost:3000`). No app do Bling, em **Webhooks**, cadastre o servidor `https://<seu-tunel>/webhooks/bling` e ative os eventos de **Estoques**.

## Testes

```bash
npm test
```

17 testes cobrem assinatura, duplicatas, coalescência, reprocessamento, falhas permanentes, esgotamento de tentativas, recuperação após queda, backoff, limite de requisições e renovação de token OAuth.

## Estrutura

```
src/
  app.ts               rotas HTTP (webhook, health, admin)
  server.ts            inicialização e ligação das peças
  config.ts            variáveis de ambiente validadas com zod
  db.ts                SQLite: eventos recebidos, fila de jobs, tokens
  queue/worker.ts      worker com backoff exponencial e falhas definitivas
  sync/stockSync.ts    regra de negócio (independente das APIs)
  webhooks/bling.ts    assinatura HMAC e formato do webhook
  clients/             clientes Bling e Nuvemshop + simuladores
  demo.ts              demonstração dos cenários
```

## Adaptando para outro projeto

A regra de negócio só conhece as interfaces `BlingApi` e `NuvemshopApi` (`src/clients/types.ts`). Trocar o Bling pelo Tiny, ou a Nuvemshop pela Shopify, é escrever um novo adaptador, sem mexer na fila, no worker ou nos testes de confiabilidade.

> Os nomes de campos das APIs do Bling e da Nuvemshop estão isolados nos arquivos de `src/clients/` e `src/webhooks/`. Confira-os na documentação oficial de cada plataforma antes de ir para produção.

## Licença

MIT
