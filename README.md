# CattleVision Backend

API RESTful, camada de persistência e motor de visão computacional da plataforma **CattleVision**, responsável pela gestão do rebanho, autenticação JWT, armazenamento de mídias, **IA de identificação/enquadramento (`identifier.onnx`)** e **IA de avaliação do Índice de Condição Corporal — ICS (`ics_yolo26m.onnx`)**.

> **Importante — Diferença entre CattleVision e CattleCapture**
>
> | Aspecto | **CattleVision** (`cattle-vision-backend` + `cattle-vision-frontend`) | **CattleCapture** (`cattle-capture`) |
> |---|---|---|
> | **Finalidade principal** | **Avaliação zootécnica completa com escore corporal (ICS)** | **Captura padronizada e curadoria de dataset zootécnico** |
> | **IA de Identificação / Enquadramento (`identifier.onnx` + guardas)** | **Sim** (servidor ONNX + modelos expostos para Edge AI) | **Sim** (servidor ONNX + modelos expostos para Edge AI) |
> | **IA de Avaliação de ICS (`YOLO26m` / Escala 1,0–5,0)** | **Sim** (`ics_yolo26m.onnx` via `onnxruntime-node` + fila persistente `IcsJob`) | **Não possui** (intencionalmente ausente) |
> | **Prontuário, Saúde, GPS, Guarda Compartilhada & Exportação ZIP** | **Sim** | **Sim** |
>
> Em resumo: o **CattleVision Backend** concentra toda a lógica de avaliação de **ICS (`ics_yolo26m.onnx`)** e fila de processamento corporal consumida pelo `cattle-vision-frontend`. Caso o modelo de ICS não esteja presente nem localmente nem no Vercel Blob, a API sinaliza explicitamente `aiAvailable: false` (`"A IA de avaliação de ICS ainda não está disponível neste servidor."`) sem interromper o restante do sistema.

---

## Arquitetura e Stack

- **Runtime & HTTP**: Node.js 22 + NestJS 10 + Express 4 + TypeScript 5
- **Banco de Dados**: PostgreSQL 16 via Prisma ORM 5
- **Autenticação**: JWT (`jsonwebtoken` + `bcryptjs`)
- **Armazenamento de Mídia**: Vercel Private Blob (`@vercel/blob`) com fallback automático em Data URI inline no PostgreSQL (`storage.service.ts`) + otimização via `sharp`
- **Visão Computacional (`onnxruntime-node`)**:
  - **Enquadramento e Guardas Semânticos** (versionados no Git): `identifier.onnx` (`512×512`), `version-RFB-320.onnx` (`320×240`) e `yolo11n.onnx` (`640×640`).
  - **Cálculo de ICS** (fora do Git/Vercel bundle): `models/ics_yolo26m.onnx` (`640×640`, ~`77,88 MiB`) processando fila persistente `IcsJob` (`FOR UPDATE SKIP LOCKED`).

---

## Endpoints Principais (`/api`)

- `/api/auth/*`: Registro, login JWT e gestão de perfil (`/api/auth/me`).
- `/api/animals/*`: CRUD de animais, leitura por tag RFID, guarda compartilhada/colaboradores, histórico de vacinas, doenças, localizações GPS e observações.
- `/api/photos/*`: Pontuação em tempo real (`/score`), upload (`/upload`), entrega com redimensionamento/WebP/ETag (`/:id`) e recalibração.
- `/api/ics` e `/api/ics/queue/*`: Status da IA de ICS, enfileiramento por foto/animal e drenagem da fila (`POST /api/ics/queue/process`).
- `/api/admin/*`: Gestão de usuários, regeração de ICS em lote e exportação ZIP (`metadata.csv` + `manifest.json` + imagens).
- `/api/health`: Verificação de saúde da API.

---

## Configuração das Variáveis de Ambiente (`.env`)

Baseie-se no arquivo [`.env.example`](.env.example):

| Variável | Obrigatória | Padrão / Exemplo | Descrição |
|---|---|---|---|
| `PORT` | Não | `3001` | Porta HTTP do servidor NestJS |
| `CORS_ORIGIN` | Não | `*` | `*` ou lista separada por vírgula com as origens permitidas (ex.: URL do frontend) |
| `AUTH_SECRET` | **Sim** | string aleatória >= 32 chars | Chave secreta para assinatura/validação dos tokens JWT |
| `ADMIN_EMAIL` | **Sim** | `admin@cattlecapture.com` | E-mail do administrador provisionado automaticamente |
| `ADMIN_PASSWORD` | **Sim** | senha forte em prod | Senha do administrador padrão |
| `ADMIN_NAME` | Não | `Administrador CattleVision` | Nome exibido para o usuário administrador |
| `DATA_POSTGRES_PRISMA_URL` | **Sim** | `postgresql://...?schema=public` | String de conexão principal PostgreSQL (com pooler, ex. Neon/Supabase) |
| `DATA_POSTGRES_URL_NON_POOLING` | **Sim** | `postgresql://...?schema=public` | Conexão direta PostgreSQL sem pooler para `prisma migrate` |
| `DATABASE_URL` | Opcional | igual à `DATA_POSTGRES_PRISMA_URL` | Aceita como alias pelo `with-env.js` e `env.ts` (útil em Docker) |
| `BLOB_READ_WRITE_TOKEN` | Recomendada | token Vercel Blob | Habilita storage no Vercel Blob **e** download automático de `ics_yolo26m.onnx` do Private Blob |
| `BLOB_STORE_ID` | Não | `store_...` | Identificador da Blob Store quando usando OIDC da Vercel |
| `ICS_MODEL_PATH` | Não | `/app/models/ics_yolo26m.onnx` | Caminho explícito local do ONNX de ICS (opcional; `models/ics_yolo26m.onnx` já é detectado automaticamente) |
| `ICS_MODEL_URL` | Não | URL HTTPS do `.onnx` | Sobrescreve a URL de download remoto de `ics_yolo26m.onnx` |
| `ICS_SERVICE_URL` | Não | `http://ics-worker:8000` | URL opcional de microserviço externo dedicado de ICS (`POST /evaluate`) |
| `ICS_API_TOKEN` | Não | token bearer | Token enviado ao microserviço externo (`ICS_SERVICE_URL`), se configurado |
| `AI_INFERENCE_MAX_DIM` | Não | `640` | Dimensão máxima de inferência auxiliar |

---

## Desenvolvimento Local

```bash
cd cattle-vision-backend
cp .env.example .env      # Edite DATABASE/AUTH_SECRET/ADMIN_*
npm install
npx prisma generate
npx prisma migrate deploy
npm run seed              # Cria admin e calibrações iniciais
npm run dev               # Inicia em http://localhost:3001
```

---

## Colocando em Produção — Docker (Independente)

> Ideal para rodar o backend em VM, VPS ou servidor on-premise com o modelo `ics_yolo26m.onnx` embutido localmente.

1. **Garantir o modelo `ics_yolo26m.onnx` na pasta local (fora do Git):**
   - Coloque o arquivo em `cattle-vision-backend/models/ics_yolo26m.onnx`.
   - Ele está ignorado no `.gitignore` (não sobe para o repositório), mas **não** está no `.dockerignore`, então será copiado para `/app/models/ics_yolo26m.onnx` dentro da imagem Docker.
   - *(Se o arquivo não estiver presente e não houver `BLOB_READ_WRITE_TOKEN` configurado, o container sobe normalmente e a API passa a informar que a IA de ICS ainda não está disponível.)*

2. **Configurar variáveis no ambiente do Docker (`docker-compose.yml` ou `.env`):**
   - Defina obrigatoriamente `AUTH_SECRET`, `ADMIN_EMAIL`, `ADMIN_PASSWORD` e `CORS_ORIGIN` (ex.: URL do frontend, ou `*` se o frontend acessar via proxy server-side).
   - Se for usar Vercel Blob remoto em vez de banco inline para fotos, preencha `BLOB_READ_WRITE_TOKEN`.

3. **Subir Backend + PostgreSQL via Compose do próprio backend:**
   ```bash
   cd cattle-vision-backend
   docker compose up -d --build
   ```
   O script de boot (`scripts/safe-start.js`) executa automaticamente backup JSON preventivo em `/app/backups`, aplica `npx prisma migrate deploy` de forma não-destrutiva e sobe o servidor na porta `3001`.

4. **Popular seed inicial (primeira subida, opcional pois o login admin já faz upsert):**
   ```bash
   docker exec -it cattle-vision-backend npm run seed
   ```

5. **Verificar funcionamento:**
   - API Health: `curl http://localhost:3001/api/health`
   - Status da IA de ICS: `curl http://localhost:3001/api/ics` (deve retornar `"aiAvailable": true` quando `ics_yolo26m.onnx` estiver carregável).
   - Volumes persistentes criados: `./storage` (`/app/storage`), `./backups` (`/app/backups`) e `postgres_data`.

---

## Colocando em Produção — Vercel (Serverless)

> O `vercel.json` já está configurado para região `gru1` (São Paulo), entrada `api/index.ts`, `maxDuration: 60s` e inclusão automática dos modelos leves + binários Linux x64 do `onnxruntime-node`. O modelo pesado `ics_yolo26m.onnx` fica listado no `.vercelignore` para manter o bundle abaixo de `250 MB` e é baixado sob demanda para `/tmp/ics_yolo26m.onnx`.

1. **Criar o Banco PostgreSQL gerenciado** (Neon, Supabase ou Vercel Postgres) e anotar:
   - Connection string com pooler → `DATA_POSTGRES_PRISMA_URL`
   - Connection string direta (sem pooler) → `DATA_POSTGRES_URL_NON_POOLING`

2. **Configurar o Vercel Private Blob (para fotos e para o modelo ICS):**
   - No painel da Vercel (**Storage → Blob**), crie uma store **Private** (ou use a existente).
   - Copie `BLOB_READ_WRITE_TOKEN` e `BLOB_STORE_ID`.
   - Faça o upload do arquivo `ics_yolo26m.onnx` para o caminho `models/ics_yolo26m.onnx` nesse Blob (ou defina `ICS_MODEL_URL` apontando para onde o arquivo estiver hospedado).
   - *(Se não quiser subir a IA de ICS ainda, deixe sem `ICS_MODEL_URL` e sem o arquivo no Blob: o sistema informará que a IA de ICS ainda não está disponível.)*

3. **Aplicar migrações e seed apontando para o banco de produção:**
   ```bash
   cd cattle-vision-backend
   # Garanta que DATA_POSTGRES_PRISMA_URL e DATA_POSTGRES_URL_NON_POOLING no .env apontam para a produção
   npx prisma migrate deploy
   npm run seed
   ```

4. **Configurar as Environment Variables no projeto da Vercel (`cattle-vision-backend`):**
   - `AUTH_SECRET` (chave forte única)
   - `ADMIN_EMAIL`, `ADMIN_PASSWORD`, `ADMIN_NAME`
   - `CORS_ORIGIN` (`https://seu-frontend.vercel.app` ou `*`)
   - `DATA_POSTGRES_PRISMA_URL`
   - `DATA_POSTGRES_URL_NON_POOLING`
   - `BLOB_READ_WRITE_TOKEN` e `BLOB_STORE_ID`

5. **Publicar em produção:**
   ```bash
   cd cattle-vision-backend
   npx vercel link         # apenas na primeira vez
   npx vercel --prod
   ```
   Valide acessando `https://sua-api.vercel.app/api/health` e `https://sua-api.vercel.app/api/ics`.
